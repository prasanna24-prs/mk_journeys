import { describe, expect, it, afterAll, beforeAll } from 'vitest';
import { firestore } from '../src/firebase.js';
import { config } from '../src/config.js';
import {
  adminSettingsSchema,
  defaultAdminSettings,
  CANONICAL_TRIP_ID,
  SEAT_LAYOUT,
  SEAT_COORDINATES
} from '../src/settingsSchema.js';
import {
  getPassengerDeterministicId,
  lockSeatFirestore,
  releaseSeatLockFirestore,
  createBookingFirestore,
  updateAdminBookingStatusFirestore,
  getTripFirestore,
  getSeatsFirestore,
  updateSeatEnabledFirestore,
  getAdminSettingsFirestore,
  updateAdminSettingsFirestore,
  getAdminSeatsFirestore,
  getAdminTripsFirestore,
  updateTripFirestore,
  guardTestWrites,
  BookingStatusEnum,
  FirestoreError
} from '../src/firestoreService.js';
import {
  runFirestoreBootstrap,
  BootstrapVerificationError
} from '../src/firestoreBootstrap.js';

const isEmulatorActive = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const emulatorDescribe = isEmulatorActive ? describe : describe.skip;

function assertEmulatorActive(suiteName = 'Integration test') {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      `[EMULATOR GUARD] ${suiteName} refused: FIRESTORE_EMULATOR_HOST is not set. Refusing to run tests against production project 'mk-journeys-5cf75'.`
    );
  }
}

describe('Stage 14B.2A: Firestore Foundation & Concurrency Verification', () => {
  const testTripId = `test-foundation-${Date.now()}`;
  const testUserA = `cust-found-a-${Date.now()}`;
  const testUserB = `cust-found-b-${Date.now()}`;
  const cleanupRefs = [];

  afterAll(async () => {
    if (isEmulatorActive && firestore) {
      for (const ref of cleanupRefs) {
        await ref.delete().catch(() => {});
      }
      // Clean up test trip subcollection
      const seats = await firestore.collection('trips').doc(testTripId).collection('seats').get().catch(() => ({ docs: [] }));
      for (const d of seats.docs || []) {
        await d.ref.delete().catch(() => {});
      }
      await firestore.collection('trips').doc(testTripId).delete().catch(() => {});
    }
  });

  describe('1. Settings Schema Isolation & Defaults', () => {
    it('exports schemas and valid defaults without circular dependencies', () => {
      expect(CANONICAL_TRIP_ID).toBe('a08c8a08-484f-49c9-9b22-3933b7240e5b');
      expect(SEAT_LAYOUT).toHaveLength(21);
      expect(SEAT_COORDINATES).toHaveLength(21);

      const parsed = adminSettingsSchema.safeParse(defaultAdminSettings);
      expect(parsed.success).toBe(true);
      expect(parsed.data.companyName).toBe('MK JOURNEYS');
      expect(parsed.data.maxPassengersPerBooking).toBe(21);
    });

    it('rejects invalid admin settings schemas', () => {
      const invalid = { ...defaultAdminSettings, maxPassengersPerBooking: 99 };
      const parsed = adminSettingsSchema.safeParse(invalid);
      expect(parsed.success).toBe(false);
    });
  });

  describe('2. Seat Layout Verification (Exactly 21 Seats, No Driver Seat)', () => {
    it('verifies all 21 seats are unique and in range 1-21', () => {
      const numbers = SEAT_LAYOUT.map((s) => s.number);
      const uniqueNumbers = new Set(numbers);
      expect(uniqueNumbers.size).toBe(21);
      expect(Math.min(...numbers)).toBe(1);
      expect(Math.max(...numbers)).toBe(21);
      expect(numbers).not.toContain(0);
      expect(numbers).not.toContain('driver');
    });

    it('verifies Row 1-4 are standard 2x2 and Row 5 is rear 5-bench', () => {
      const rearSeats = SEAT_LAYOUT.filter((s) => s.row === 5);
      expect(rearSeats).toHaveLength(5);
      expect(rearSeats.map((s) => s.number)).toEqual([17, 18, 19, 20, 21]);

      const centerSeat = rearSeats.find((s) => s.side === 'center');
      expect(centerSeat).toBeDefined();
      expect(centerSeat.number).toBe(19);
      expect(centerSeat.type).toBe('center');
    });
  });

  describe('3. Deterministic Passenger HMAC Identifier', () => {
    it('generates consistent, deterministic HMACs for normalized inputs', () => {
      const p1 = { email: 'Traveller@Example.com ', phone: '+91 98765 43210' };
      const p2 = { email: 'traveller@example.com', phone: '+919876543210' };
      const hash1 = getPassengerDeterministicId(p1);
      const hash2 = getPassengerDeterministicId(p2);
      expect(hash1).toBe(hash2);
      expect(hash1).toHaveLength(64);
    });

    it('falls back to normalized phone when email is absent', () => {
      const p = { fullName: 'No Email Traveller', phone: '+91-9988776655' };
      const hash = getPassengerDeterministicId(p);
      expect(hash).toBeDefined();
      expect(hash).toHaveLength(64);
    });

    it('fails safely with FirestoreError 500 when secret is missing or insufficient', () => {
      const originalSecret = config.passengerReservationSecret;
      try {
        config.passengerReservationSecret = '';
        expect(() => getPassengerDeterministicId({ email: 'test@example.com' })).toThrow(FirestoreError);
        expect(() => getPassengerDeterministicId({ email: 'test@example.com' })).toThrow(/PASSENGER_RESERVATION_SECRET is not configured or is insufficient/);

        config.passengerReservationSecret = 'short-secret-under-32';
        expect(() => getPassengerDeterministicId({ email: 'test@example.com' })).toThrow(FirestoreError);
        expect(() => getPassengerDeterministicId({ email: 'test@example.com' })).toThrow(/PASSENGER_RESERVATION_SECRET is not configured or is insufficient/);
      } finally {
        config.passengerReservationSecret = originalSecret;
      }
    });

    it('enforces emulator guard and blocks writes against live Firestore in test environment', () => {
      const orig = process.env.FIRESTORE_EMULATOR_HOST;
      delete process.env.FIRESTORE_EMULATOR_HOST;
      try {
        expect(() => guardTestWrites('Unit test write')).toThrow(FirestoreError);
        expect(() => guardTestWrites('Unit test write')).toThrow(/EMULATOR SAFETY GUARD/);
        expect(() => assertEmulatorActive('Unit test write')).toThrow(/EMULATOR GUARD/);
      } finally {
        if (orig) process.env.FIRESTORE_EMULATOR_HOST = orig;
      }
    });
  });

  emulatorDescribe('4. Bootstrap Dry-Run Safety & Idempotent Verification', () => {
    beforeAll(() => assertEmulatorActive('Bootstrap Verification'));
    it('reports intended actions in dryRun mode without executing writes', async () => {
      const report = await runFirestoreBootstrap({
        dryRun: true,
        execute: false,
        tripId: testTripId
      });
      expect(report.dryRun).toBe(true);
      expect(report.tripId).toBe(testTripId);
      expect(report.trip.action).toBe('WOULD_CREATE');
      expect(report.seats.action).toBe('WOULD_CREATE_MISSING');
      expect(report.seats.missingSeats).toHaveLength(21);

      // Verify no documents were written
      const tripSnap = await firestore.collection('trips').doc(testTripId).get();
      expect(tripSnap.exists).toBe(false);
    });

    it('rejects execution if ALLOW_FIRESTORE_BOOTSTRAP is not true', async () => {
      const originalEnv = process.env.ALLOW_FIRESTORE_BOOTSTRAP;
      delete process.env.ALLOW_FIRESTORE_BOOTSTRAP;
      try {
        await expect(
          runFirestoreBootstrap({ dryRun: false, execute: true, tripId: testTripId })
        ).rejects.toThrow(/ALLOW_FIRESTORE_BOOTSTRAP must be explicitly set/);
      } finally {
        if (originalEnv) process.env.ALLOW_FIRESTORE_BOOTSTRAP = originalEnv;
      }
    });

    it('initializes 21 seats and verifies idempotency on an isolated test trip', async () => {
      process.env.ALLOW_FIRESTORE_BOOTSTRAP = 'true';
      const testSettingsDocPath = `settings/test-admin-${Date.now()}`;
      try {
        const result = await runFirestoreBootstrap({
          dryRun: false,
          execute: true,
          tripId: testTripId,
          settingsDocPath: testSettingsDocPath
        });
        expect(result.verified).toBe(true);

        const seatsSnap = await firestore.collection('trips').doc(testTripId).collection('seats').get();
        expect(seatsSnap.size).toBe(21);

        // Manually disable seat 8
        const seat8Ref = firestore.collection('trips').doc(testTripId).collection('seats').doc('8');
        await seat8Ref.update({ enabled: false });

        // Run bootstrap a second time: must preserve disabled seat 8 and not re-create
        const result2 = await runFirestoreBootstrap({
          dryRun: false,
          execute: true,
          tripId: testTripId,
          settingsDocPath: testSettingsDocPath
        });
        expect(result2.verified).toBe(true);

        const seat8After = await seat8Ref.get();
        expect(seat8After.data().enabled).toBe(false);
      } finally {
        delete process.env.ALLOW_FIRESTORE_BOOTSTRAP;
        if (firestore) {
          await firestore.doc(testSettingsDocPath).delete().catch(() => {});
        }
      }
    });
  });

  emulatorDescribe('5. Seat Lock Quota Concurrency (userTripLocks)', () => {
    beforeAll(() => assertEmulatorActive('Seat Lock Quota'));
    const lockTripId = `trip-lock-quota-${Date.now()}`;
    const quotaUser = `user-quota-${Date.now()}`;

    afterAll(async () => {
      if (firestore) {
        await firestore.collection('seatLocks').doc(`${lockTripId}_1`).delete().catch(() => {});
        await firestore.collection('seatLocks').doc(`${lockTripId}_2`).delete().catch(() => {});
        await firestore.collection('seatLocks').doc(`${lockTripId}_3`).delete().catch(() => {});
        await firestore.collection('userTripLocks').doc(`${lockTripId}_${quotaUser}`).delete().catch(() => {});
      }
    });

    it('enforces maxPassengersPerBooking limit atomically', async () => {
      // Lock seat 1 with maxPassengers = 2
      const lock1 = await lockSeatFirestore({
        tripId: lockTripId,
        seatNumber: 1,
        userId: quotaUser,
        ttlMinutes: 10,
        maxPassengers: 2
      });
      expect(lock1.locked).toBe(true);

      // Lock seat 2 (quota reaches 2 of 2)
      const lock2 = await lockSeatFirestore({
        tripId: lockTripId,
        seatNumber: 2,
        userId: quotaUser,
        ttlMinutes: 10,
        maxPassengers: 2
      });
      expect(lock2.locked).toBe(true);

      // Lock seat 3 (must fail with 409 limit exceeded)
      await expect(
        lockSeatFirestore({
          tripId: lockTripId,
          seatNumber: 3,
          userId: quotaUser,
          ttlMinutes: 10,
          maxPassengers: 2
        })
      ).rejects.toThrow(/A booking can include at most 2 passengers/);
    });

    it('allows lock refresh without counting as an additional seat', async () => {
      // Refreshing seat 1 should succeed even when quota is full (2 of 2)
      const refreshed = await lockSeatFirestore({
        tripId: lockTripId,
        seatNumber: 1,
        userId: quotaUser,
        ttlMinutes: 10,
        maxPassengers: 2
      });
      expect(refreshed.locked).toBe(true);
    });

    it('excludes expired locks from quota calculations', async () => {
      // Manually set seat 1 to expired in userTripLocks
      const userLockRef = firestore.collection('userTripLocks').doc(`${lockTripId}_${quotaUser}`);
      await userLockRef.set({
        locks: {
          '1': Date.now() - 5000, // Expired 5 seconds ago
          '2': Date.now() + 600000 // Active
        }
      }, { merge: true });

      // Now active count is 1 of 2. Locking seat 3 must succeed!
      const lock3 = await lockSeatFirestore({
        tripId: lockTripId,
        seatNumber: 3,
        userId: quotaUser,
        ttlMinutes: 10,
        maxPassengers: 2
      });
      expect(lock3.locked).toBe(true);
    });

    it('safely releases locks and updates the user registry', async () => {
      await releaseSeatLockFirestore({
        tripId: lockTripId,
        seatNumber: 3,
        userId: quotaUser
      });

      const lock3Snap = await firestore.collection('seatLocks').doc(`${lockTripId}_3`).get();
      expect(lock3Snap.exists).toBe(false);

      const userLockDoc = await firestore.collection('userTripLocks').doc(`${lockTripId}_${quotaUser}`).get();
      expect(userLockDoc.data().locks['3']).toBeUndefined();
    });
  });

  emulatorDescribe('6. Passenger Reservation Concurrency (tripPassengerReservations)', () => {
    beforeAll(() => assertEmulatorActive('Passenger Reservation Concurrency'));
    const bookingTripId = `trip-pass-concur-${Date.now()}`;
    const customer1 = `cust-booking-1-${Date.now()}`;
    const customer2 = `cust-booking-2-${Date.now()}`;
    let createdBookingRef = null;

    afterAll(async () => {
      if (firestore) {
        if (createdBookingRef) {
          await firestore.collection('bookings').doc(createdBookingRef).delete().catch(() => {});
        }
        await firestore.collection('seatLocks').doc(`${bookingTripId}_10`).delete().catch(() => {});
        await firestore.collection('seatLocks').doc(`${bookingTripId}_11`).delete().catch(() => {});
        await firestore.collection('seatReservations').doc(`${bookingTripId}_10`).delete().catch(() => {});
        await firestore.collection('seatReservations').doc(`${bookingTripId}_11`).delete().catch(() => {});
        await firestore.collection('userTripLocks').doc(`${bookingTripId}_${customer1}`).delete().catch(() => {});
        await firestore.collection('userTripLocks').doc(`${bookingTripId}_${customer2}`).delete().catch(() => {});
      }
    });

    it('rejects duplicate passengers within the same booking', async () => {
      const duplicatePassengers = [
        { seatNumber: 10, fullName: 'Alice Smith', email: 'alice@mktest.com', phone: '+919111122222' },
        { seatNumber: 11, fullName: 'Alice Duplicate', email: 'alice@mktest.com', phone: '+919111122222' }
      ];

      await expect(
        createBookingFirestore({
          customerUid: customer1,
          customerEmail: 'alice@mktest.com',
          customerName: 'Alice',
          tripId: bookingTripId,
          seats: [10, 11],
          passengers: duplicatePassengers,
          idempotencyKey: `idem-dup-${Date.now()}`
        })
      ).rejects.toThrow(/Duplicate passenger/);
    });

    it('prevents conflicting concurrent bookings for the same passenger across customers', async () => {
      // First lock seats for customer1 and customer2
      await lockSeatFirestore({ tripId: bookingTripId, seatNumber: 10, userId: customer1 });
      await lockSeatFirestore({ tripId: bookingTripId, seatNumber: 11, userId: customer2 });

      // Customer 1 books Passenger Bob on seat 10
      const booking1 = await createBookingFirestore({
        customerUid: customer1,
        customerEmail: 'customer1@mktest.com',
        customerName: 'Customer 1',
        tripId: bookingTripId,
        seats: [10],
        passengers: [
          { seatNumber: 10, fullName: 'Bob Jones', email: 'bob.jones@mktest.com', phone: '+919333344444' }
        ],
        idempotencyKey: `idem-bob-1-${Date.now()}`
      });
      expect(booking1.booking.reference).toBeDefined();
      createdBookingRef = booking1.booking.reference;

      // Customer 2 attempts to book the SAME Passenger Bob on seat 11 -> must fail with 409
      await expect(
        createBookingFirestore({
          customerUid: customer2,
          customerEmail: 'customer2@mktest.com',
          customerName: 'Customer 2',
          tripId: bookingTripId,
          seats: [11],
          passengers: [
            { seatNumber: 11, fullName: 'Bob Jones Duplicate', email: 'bob.jones@mktest.com', phone: '+919333344444' }
          ],
          idempotencyKey: `idem-bob-2-${Date.now()}`
        })
      ).rejects.toThrow(/already has an active booking for this trip/);
    });

    it('releases passenger reservation when booking is cancelled or rejected', async () => {
      // Admin rejects or cancels booking 1
      const updateResult = await updateAdminBookingStatusFirestore({
        reference: createdBookingRef,
        status: BookingStatusEnum.CANCELLED,
        adminId: 'admin-test'
      });
      expect(updateResult.booking.status).toBe(BookingStatusEnum.CANCELLED);

      // Verify the deterministic reservation record is released
      const pHash = getPassengerDeterministicId({ email: 'bob.jones@mktest.com' });
      const passDoc = await firestore.collection('tripPassengerReservations').doc(`${bookingTripId}_${pHash}`).get();
      expect(passDoc.exists).toBe(true);
      expect(passDoc.data().status).toBe('RELEASED');

      // Now Customer 2 can successfully book Bob Jones on seat 11!
      const booking2 = await createBookingFirestore({
        customerUid: customer2,
        customerEmail: 'customer2@mktest.com',
        customerName: 'Customer 2',
        tripId: bookingTripId,
        seats: [11],
        passengers: [
          { seatNumber: 11, fullName: 'Bob Jones', email: 'bob.jones@mktest.com', phone: '+919333344444' }
        ],
        idempotencyKey: `idem-bob-retry-${Date.now()}`
      });
      expect(booking2.booking.reference).toBeDefined();

      // Clean up booking 2
      await firestore.collection('bookings').doc(booking2.booking.reference).delete().catch(() => {});
      await firestore.collection('tripPassengerReservations').doc(`${bookingTripId}_${pHash}`).delete().catch(() => {});
    });
  });

  emulatorDescribe('7. Foundation Read and Write Services', () => {
    beforeAll(() => assertEmulatorActive('Foundation Read and Write Services'));

    it('retrieves trip configuration and active trip', async () => {
      const trip = await getTripFirestore(testTripId);
      expect(trip.id).toBe(testTripId);
      expect(trip.capacity).toBe(21);
    });

    it('retrieves 21 seats with proper availability statuses', async () => {
      const seats = await getSeatsFirestore(testTripId);
      expect(seats).toHaveLength(21);
      expect(seats[0].number).toBe(1);
      expect(seats[20].number).toBe(21);
      // Seat 8 was marked disabled in previous test
      expect(seats[7].number).toBe(8);
      expect(seats[7].enabled).toBe(false);
      expect(seats[7].status).toBe('unavailable');
    });

    it('updates seat enabled status safely', async () => {
      const updated = await updateSeatEnabledFirestore(testTripId, 8, true);
      expect(updated.enabled).toBe(true);
      expect(updated.status).toBe('AVAILABLE');

      const rechecked = await getSeatsFirestore(testTripId);
      expect(rechecked[7].enabled).toBe(true);
      expect(rechecked[7].status).toBe('available');
    });

    it('retrieves admin seats with accurate operational statuses', async () => {
      const adminSeats = await getAdminSeatsFirestore(testTripId);
      expect(adminSeats).toHaveLength(21);
      expect(adminSeats[0]).toMatchObject({
        number: 1,
        enabled: true,
        status: 'AVAILABLE'
      });
    });

    it('updates trip settings and retrieves admin trips in Firestore', async () => {
      const updated = await updateTripFirestore(testTripId, {
        bookingOpen: false,
        announcement: 'Foundation test trip announcement'
      });
      expect(updated.bookingOpen).toBe(false);
      expect(updated.announcement).toBe('Foundation test trip announcement');

      const recheckedTrip = await getTripFirestore(testTripId);
      expect(recheckedTrip.bookingOpen).toBe(false);
      expect(recheckedTrip.announcement).toBe('Foundation test trip announcement');

      const trips = await getAdminTripsFirestore();
      expect(Array.isArray(trips)).toBe(true);
      expect(trips.length).toBeGreaterThanOrEqual(1);
    });

    it('reads and updates admin settings safely in Firestore using isolated path', async () => {
      const isolatedDocPath = `settings/test-admin-${Date.now()}`;
      try {
        const settings = await getAdminSettingsFirestore(isolatedDocPath);
        expect(settings.companyName).toBe('MK JOURNEYS');

        const updated = await updateAdminSettingsFirestore(
          { announcementMessage: 'Foundation Test Announcement' },
          isolatedDocPath
        );
        expect(updated.announcementMessage).toBe('Foundation Test Announcement');

        const rechecked = await getAdminSettingsFirestore(isolatedDocPath);
        expect(rechecked.announcementMessage).toBe('Foundation Test Announcement');
      } finally {
        if (firestore) {
          await firestore.doc(isolatedDocPath).delete().catch(() => {});
        }
      }
    });
  });
});
