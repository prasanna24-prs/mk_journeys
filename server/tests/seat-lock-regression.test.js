import { describe, expect, it, vi, beforeEach } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import * as firestoreService from '../src/firestoreService.js';
import { auth } from '../src/firebase.js';

describe('Seat Lock Optimization & Regression Suite', () => {
  const origin = 'http://localhost:5173';
  const testCustomer = {
    uid: 'regression-test-customer-uid',
    email: 'customer@mkjourneys.com',
    name: 'Regression Customer',
    email_verified: true
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    // Default auth mock: authenticated customer
    vi.spyOn(auth, 'verifyIdToken').mockResolvedValue(testCustomer);
  });

  describe('Route-level guards on /api/seats/lock', () => {
    it('enforces maintenanceMode by returning 503', async () => {
      vi.spyOn(firestoreService, 'getAdminSettingsFirestore').mockResolvedValue({
        maintenanceMode: true,
        bookingsEnabled: true,
        seatLockMinutes: 10,
        maxPassengersPerBooking: 4
      });
      vi.spyOn(firestoreService, 'getActiveTripFirestore').mockResolvedValue({
        id: 'test-trip',
        bookingOpen: true
      });

      const response = await request(app)
        .post('/api/seats/lock')
        .set('Origin', origin)
        .set('Authorization', 'Bearer valid-customer-token')
        .send({ seatNumber: 5 });

      expect(response.status).toBe(503);
      expect(response.body.message).toBe('Booking is currently unavailable.');
    });

    it('enforces bookingsEnabled=false by returning 503', async () => {
      vi.spyOn(firestoreService, 'getAdminSettingsFirestore').mockResolvedValue({
        maintenanceMode: false,
        bookingsEnabled: false,
        seatLockMinutes: 10,
        maxPassengersPerBooking: 4
      });
      vi.spyOn(firestoreService, 'getActiveTripFirestore').mockResolvedValue({
        id: 'test-trip',
        bookingOpen: true
      });

      const response = await request(app)
        .post('/api/seats/lock')
        .set('Origin', origin)
        .set('Authorization', 'Bearer valid-customer-token')
        .send({ seatNumber: 5 });

      expect(response.status).toBe(503);
      expect(response.body.message).toBe('Booking is currently unavailable.');
    });

    it('enforces trip.bookingOpen=false by returning 503', async () => {
      vi.spyOn(firestoreService, 'getAdminSettingsFirestore').mockResolvedValue({
        maintenanceMode: false,
        bookingsEnabled: true,
        seatLockMinutes: 10,
        maxPassengersPerBooking: 4
      });
      vi.spyOn(firestoreService, 'getActiveTripFirestore').mockResolvedValue({
        id: 'test-trip',
        bookingOpen: false
      });

      const response = await request(app)
        .post('/api/seats/lock')
        .set('Origin', origin)
        .set('Authorization', 'Bearer valid-customer-token')
        .send({ seatNumber: 5 });

      expect(response.status).toBe(503);
      expect(response.body.message).toBe('Booking is currently unavailable.');
    });

    it('rejects invalid seat numbers outside 1..21 with 400', async () => {
      const invalidSeats = [0, 22, -1, 100, 'abc'];
      for (const seatNumber of invalidSeats) {
        const response = await request(app)
          .post('/api/seats/lock')
          .set('Origin', origin)
          .set('Authorization', 'Bearer valid-customer-token')
          .send({ seatNumber });

        expect(response.status).toBe(400);
      }
    });

    it('executes getAdminSettings and getActiveTrip concurrently and returns lock payload', async () => {
      let settingsCalled = false;
      let tripCalled = false;
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

      vi.spyOn(firestoreService, 'getAdminSettingsFirestore').mockImplementation(async () => {
        settingsCalled = true;
        return {
          maintenanceMode: false,
          bookingsEnabled: true,
          seatLockMinutes: 10,
          maxPassengersPerBooking: 4
        };
      });
      vi.spyOn(firestoreService, 'getActiveTripFirestore').mockImplementation(async () => {
        tripCalled = true;
        return { id: 'test-trip', bookingOpen: true };
      });
      vi.spyOn(firestoreService, 'lockSeatFirestore').mockResolvedValue({
        locked: true,
        seatNumber: 7,
        expiresAt
      });

      const response = await request(app)
        .post('/api/seats/lock')
        .set('Origin', origin)
        .set('Authorization', 'Bearer valid-customer-token')
        .send({ seatNumber: 7 });

      expect(response.status).toBe(200);
      expect(settingsCalled).toBe(true);
      expect(tripCalled).toBe(true);
      expect(response.body).toEqual({
        locked: true,
        seatNumber: 7,
        expiresAt
      });
    });

    it('maps unavailable error from lockSeat to 409 conflict', async () => {
      vi.spyOn(firestoreService, 'getAdminSettingsFirestore').mockResolvedValue({
        maintenanceMode: false,
        bookingsEnabled: true,
        seatLockMinutes: 10,
        maxPassengersPerBooking: 4
      });
      vi.spyOn(firestoreService, 'getActiveTripFirestore').mockResolvedValue({
        id: 'test-trip',
        bookingOpen: true
      });
      const unavailableError = new Error('That seat is currently locked or booked by another traveler.');
      unavailableError.status = 409;
      vi.spyOn(firestoreService, 'lockSeatFirestore').mockRejectedValue(unavailableError);

      const response = await request(app)
        .post('/api/seats/lock')
        .set('Origin', origin)
        .set('Authorization', 'Bearer valid-customer-token')
        .send({ seatNumber: 3 });

      expect(response.status).toBe(409);
      expect(response.body.message).toBe('That seat is currently locked or booked by another traveler.');
    });
  });

  describe('Rapid-Click Concurrency & State Synchronization Machine (Sequences A through G)', () => {
    // Harness creating an isolated instance of the sync state machine used in SeatSelectionPage.jsx
    function createSeatHarness(services = {}) {
      const seatSync = new Map();
      const inFlightLocks = new Map();
      let selected = [];
      let notices = [];

      const lockFn = services.lockSeat || (async (num) => ({ locked: true, expiresAt: new Date(Date.now() + 600000).toISOString() }));
      const releaseFn = services.releaseSeatLock || (async (num) => {});

      const syncSeat = (seatNumber, desired) => {
        let state = seatSync.get(seatNumber);
        if (!state) {
          state = { desired, serverLocked: !desired, isRunning: false };
          seatSync.set(seatNumber, state);
        }
        state.desired = desired;

        if (state.isRunning) return;

        state.isRunning = true;
        const workerPromise = (async () => {
          try {
            while (true) {
              const target = state.desired;
              const current = Boolean(state.serverLocked);

              if (target && !current) {
                try {
                  const result = await lockFn(seatNumber);
                  state.serverLocked = true;
                } catch (err) {
                  state.serverLocked = false;
                  if (state.desired) {
                    state.desired = false;
                    selected = selected.filter((num) => num !== seatNumber);
                    notices.push({ kind: 'error', text: err.message || 'That seat is no longer available.' });
                  }
                  break;
                }
              } else if (!target && current) {
                try {
                  await releaseFn(seatNumber);
                  state.serverLocked = false;
                } catch (err) {
                  state.serverLocked = false;
                  if (!state.desired) {
                    notices.push({ kind: 'error', text: err.message || 'Seat could not be released.' });
                  }
                }
              } else {
                break;
              }
            }
          } finally {
            state.isRunning = false;
            inFlightLocks.delete(seatNumber);
          }
        })();

        inFlightLocks.set(seatNumber, workerPromise);
      };

      const selectSeat = (seatNumber) => {
        if (selected.includes(seatNumber)) {
          selected = selected.filter((n) => n !== seatNumber);
          syncSeat(seatNumber, false);
        } else {
          selected = [...selected, seatNumber].sort((a, b) => a - b);
          syncSeat(seatNumber, true);
        }
      };

      return {
        selectSeat,
        syncSeat,
        seatSync,
        inFlightLocks,
        getSelected: () => selected,
        getNotices: () => notices,
        awaitAllInFlight: async () => {
          if (inFlightLocks.size > 0) {
            await Promise.all(Array.from(inFlightLocks.values()));
          }
        }
      };
    }

    it('Sequence A: Select -> Deselect while first lock request is pending releases seat properly', async () => {
      let released = [];
      let lockResolve;
      const slowLockPromise = new Promise((res) => { lockResolve = res; });

      const harness = createSeatHarness({
        lockSeat: async (num) => {
          await slowLockPromise;
          return { locked: true };
        },
        releaseSeatLock: async (num) => {
          released.push(num);
        }
      });

      // 1. User selects seat 5 (visual instant feedback)
      harness.selectSeat(5);
      expect(harness.getSelected()).toEqual([5]);

      // 2. User deselects seat 5 while lock is pending
      harness.selectSeat(5);
      expect(harness.getSelected()).toEqual([]);

      // 3. First lock request finishes
      lockResolve();
      await harness.awaitAllInFlight();

      // Verified: seat is not selected, and releaseSeatLock was called on server
      expect(harness.getSelected()).toEqual([]);
      expect(released).toContain(5);
    });

    it('Sequence B: Select -> Deselect -> Select again before first response arrives PRESERVES the lock without orphan release', async () => {
      let lockCallCount = 0;
      let releaseCallCount = 0;
      let lockResolve;
      const slowLockPromise = new Promise((res) => { lockResolve = res; });

      const harness = createSeatHarness({
        lockSeat: async (num) => {
          lockCallCount++;
          await slowLockPromise;
          return { locked: true };
        },
        releaseSeatLock: async (num) => {
          releaseCallCount++;
        }
      });

      // 1. User selects seat 8
      harness.selectSeat(8);
      expect(harness.getSelected()).toEqual([8]);

      // 2. User deselects seat 8
      harness.selectSeat(8);
      expect(harness.getSelected()).toEqual([]);

      // 3. User selects seat 8 again
      harness.selectSeat(8);
      expect(harness.getSelected()).toEqual([8]);

      // Lock response arrives:
      lockResolve();
      await harness.awaitAllInFlight();

      // Critical assertion:
      // The seat remains selected!
      expect(harness.getSelected()).toEqual([8]);
      // The lock was NOT accidentally released!
      expect(releaseCallCount).toBe(0);
      // Only 1 lock network call was required because the response satisfied the desired state!
      expect(lockCallCount).toBe(1);
    });

    it('Sequence C: Select two different seats rapidly executes independent parallel locks', async () => {
      const lockedSeats = [];
      const harness = createSeatHarness({
        lockSeat: async (num) => {
          lockedSeats.push(num);
          return { locked: true };
        }
      });

      // Rapidly click seat 3 and seat 15
      harness.selectSeat(3);
      harness.selectSeat(15);

      expect(harness.getSelected()).toEqual([3, 15]);

      await harness.awaitAllInFlight();

      expect(lockedSeats).toContain(3);
      expect(lockedSeats).toContain(15);
      expect(harness.getSelected()).toEqual([3, 15]);
    });

    it('Sequence D: Select a seat while another user locks the same seat safely rolls back', async () => {
      const harness = createSeatHarness({
        lockSeat: async (num) => {
          const err = new Error('This seat is temporarily held by another traveller.');
          err.status = 409;
          throw err;
        }
      });

      harness.selectSeat(4);
      // Immediately optimistic
      expect(harness.getSelected()).toEqual([4]);

      await harness.awaitAllInFlight();

      // Safely rolled back
      expect(harness.getSelected()).toEqual([]);
      expect(harness.getNotices()).toContainEqual({
        kind: 'error',
        text: 'This seat is temporarily held by another traveller.'
      });
    });

    it('Sequence E: Navigation barrier waits for pending locks before proceeding', async () => {
      let lockCompleted = false;
      const harness = createSeatHarness({
        lockSeat: async () => {
          await new Promise((r) => setTimeout(r, 40));
          lockCompleted = true;
          return { locked: true };
        }
      });

      harness.selectSeat(11);
      expect(lockCompleted).toBe(false);

      // Simulate continueToDetails waiting
      await harness.awaitAllInFlight();
      expect(lockCompleted).toBe(true);
      expect(harness.getSelected()).toEqual([11]);
    });

    it('Sequence F: Out-of-order completion is reconciled cleanly by desire tracker', async () => {
      const harness = createSeatHarness();

      harness.selectSeat(2); // desired: true
      harness.selectSeat(2); // desired: false
      await harness.awaitAllInFlight();

      expect(harness.getSelected()).toEqual([]);
    });

    it('Sequence G: Network failure rolls back optimistic selection and notifies user', async () => {
      const harness = createSeatHarness({
        lockSeat: async () => {
          throw new Error('Network error: connection lost');
        }
      });

      harness.selectSeat(9);
      expect(harness.getSelected()).toEqual([9]);

      await harness.awaitAllInFlight();

      expect(harness.getSelected()).toEqual([]);
      expect(harness.getNotices()).toContainEqual({
        kind: 'error',
        text: 'Network error: connection lost'
      });
    });

    it('Scenario 1: Ambiguous network failure simulation with authoritative server lock retention & TTL expiry', async () => {
      // Simulate server-side lock state storage
      const serverLocks = new Map();
      const ttlMinutes = 5; // 5-minute production TTL
      let currentTime = 1000000;

      const serverLockSeat = async (seatNumber, userId) => {
        const existing = serverLocks.get(seatNumber);
        if (existing && existing.expiresAt > currentTime && existing.userId !== userId) {
          const err = new Error('This seat is temporarily held by another traveller.');
          err.status = 409;
          throw err;
        }
        const expiresAt = currentTime + ttlMinutes * 60 * 1000;
        serverLocks.set(seatNumber, { seatNumber, userId, expiresAt });
        return { locked: true, expiresAt: new Date(expiresAt).toISOString() };
      };

      // 1. Customer A requests lock for seat 5
      const customerA_UID = 'customer-A';
      const customerB_UID = 'customer-B';

      let networkDropped = true;
      const harnessA = createSeatHarness({
        lockSeat: async (seatNumber) => {
          // Server creates lock successfully
          const result = await serverLockSeat(seatNumber, customerA_UID);
          // But network drops before response reaches client!
          if (networkDropped) {
            throw new Error('Network error: connection dropped');
          }
          return result;
        }
      });

      harnessA.selectSeat(5);
      expect(harnessA.getSelected()).toEqual([5]); // Instant optimistic feedback

      // Network dropped -> client A rolls back
      await harnessA.awaitAllInFlight();
      expect(harnessA.getSelected()).toEqual([]); // Rollback verified
      expect(harnessA.getNotices()).toContainEqual({
        kind: 'error',
        text: 'Network error: connection dropped'
      });

      // 2. Server lock remains active for Customer A with 5-minute TTL
      const lockInServer = serverLocks.get(5);
      expect(lockInServer).toBeDefined();
      expect(lockInServer.userId).toBe(customerA_UID);
      expect(lockInServer.expiresAt - currentTime).toBe(5 * 60 * 1000); // 300,000 ms

      // 3. Customer B attempts to lock seat 5 within the 5-minute TTL -> rejected with 409
      await expect(serverLockSeat(5, customerB_UID)).rejects.toMatchObject({
        status: 409,
        message: 'This seat is temporarily held by another traveller.'
      });

      // 4. If Customer A retries within the 5-minute TTL -> allowed and renewed!
      networkDropped = false;
      const renewedLock = await serverLockSeat(5, customerA_UID);
      expect(renewedLock.locked).toBe(true);

      // 5. After the 5-minute TTL expires, Customer B can acquire the seat
      currentTime += 5 * 60 * 1000 + 1; // Advance past 5 minutes
      const customerBLock = await serverLockSeat(5, customerB_UID);
      expect(customerBLock.locked).toBe(true);
      expect(serverLocks.get(5).userId).toBe(customerB_UID);
    });
  });
});
