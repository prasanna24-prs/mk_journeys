import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { auth, firestore } from '../src/firebase.js';
import * as firestoreService from '../src/firestoreService.js';
import {
  BookingStatusEnum,
  PaymentStatusEnum,
  lockSeatFirestore,
  releaseSeatLockFirestore
} from '../src/firestoreService.js';
import { CANONICAL_TRIP_ID, adminSettingsSchema, defaultAdminSettings } from '../src/settingsSchema.js';
import { hashToken, maskPassengerName } from '../src/utils.js';

/**
 * Isolated, optimistic-concurrency in-memory Firestore engine for concurrent lock tests.
 */
function createConcurrentMemoryDb() {
  const store = new Map();
  const versions = new Map();
  let txQueue = Promise.resolve();

  const clone = (val) => {
    if (val === null || val === undefined) return val;
    if (val instanceof Date) return new Date(val.getTime());
    if (typeof val.toDate === 'function') {
      const d = val.toDate();
      return { toDate: () => new Date(d.getTime()), toMillis: () => d.getTime() };
    }
    if (Array.isArray(val)) return val.map(clone);
    if (typeof val === 'object') {
      if (val.constructor?.name === 'FieldValue' || val._methodName === 'serverTimestamp') return new Date();
      const out = {};
      for (const [k, v] of Object.entries(val)) out[k] = clone(v);
      return out;
    }
    return val;
  };

  const makeCollection = (prefix) => ({
    doc: (id) => makeRef(`${prefix}/${id}`)
  });

  const makeRef = (path) => {
    const parts = path.split('/');
    return {
      path,
      id: parts[parts.length - 1],
      collection: (subName) => makeCollection(`${path}/${subName}`),
      get: async () => ({
        exists: store.has(path),
        id: parts[parts.length - 1],
        ref: makeRef(path),
        data: () => (store.has(path) ? clone(store.get(path)) : undefined)
      })
    };
  };

  const runCommit = (fn) => {
    const run = txQueue.then(fn, fn);
    txQueue = run.catch(() => {});
    return run;
  };

  return {
    _store: store,
    collection: (name) => makeCollection(name),
    runTransaction: async (callback) => {
      for (let attempt = 0; attempt < 25; attempt++) {
        const readVersions = new Map();
        const pendingOps = [];
        const transaction = {
          get: async (ref) => {
            await Promise.resolve();
            readVersions.set(ref.path, versions.get(ref.path) || 0);
            return ref.get();
          },
          set: (ref, data, opts = {}) => pendingOps.push({ type: 'set', path: ref.path, data, opts }),
          update: (ref, data) => pendingOps.push({ type: 'update', path: ref.path, data }),
          delete: (ref) => pendingOps.push({ type: 'delete', path: ref.path })
        };

        const result = await callback(transaction);
        const committed = await runCommit(async () => {
          for (const [docPath, expectedVersion] of readVersions.entries()) {
            if ((versions.get(docPath) || 0) !== expectedVersion) {
              return { conflict: true };
            }
          }
          for (const op of pendingOps) {
            if (op.type === 'set') {
              const next = op.opts.merge && store.has(op.path)
                ? { ...store.get(op.path), ...clone(op.data) }
                : clone(op.data);
              store.set(op.path, next);
            } else if (op.type === 'delete') {
              store.delete(op.path);
            }
            versions.set(op.path, (versions.get(op.path) || 0) + 1);
          }
          return { conflict: false, result };
        });

        if (!committed.conflict) return committed.result;
      }
      throw new Error('Too many transaction conflicts');
    }
  };
}

describe('Prompt 3: Medium-Severity Security Fixes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('Finding #3: Concurrent seat locks limit per customer', () => {
    const tripId = CANONICAL_TRIP_ID;
    const baseTime = new Date('2026-11-28T12:00:00.000Z').getTime();

    it('defaults maxConcurrentLocksPerUser to 6 while preserving maxPassengersPerBooking at 21', () => {
      expect(defaultAdminSettings.maxConcurrentLocksPerUser).toBe(6);
      expect(defaultAdminSettings.maxPassengersPerBooking).toBe(21);

      const parsed = adminSettingsSchema.safeParse({ ...defaultAdminSettings, maxConcurrentLocksPerUser: 21 });
      expect(parsed.success).toBe(true);
      expect(parsed.data.maxConcurrentLocksPerUser).toBe(21);
      expect(parsed.data.maxPassengersPerBooking).toBe(21);

      expect(adminSettingsSchema.safeParse({ ...defaultAdminSettings, maxConcurrentLocksPerUser: 0 }).success).toBe(false);
      expect(adminSettingsSchema.safeParse({ ...defaultAdminSettings, maxConcurrentLocksPerUser: 22 }).success).toBe(false);
    });

    it('allows 6 concurrent seat locks, rejects the 7th with HTTP 409, and allows renewal without exceeding limit', async () => {
      const db = createConcurrentMemoryDb();
      for (let seat = 1; seat <= 6; seat++) {
        const res = await lockSeatFirestore({
          tripId,
          seatNumber: seat,
          userId: 'cust-1',
          ttlMinutes: 5,
          maxConcurrentLocks: 6,
          dbOverride: db,
          nowMillis: baseTime
        });
        expect(res.locked).toBe(true);
      }

      // 7th distinct seat lock rejected with 409
      await expect(
        lockSeatFirestore({
          tripId,
          seatNumber: 7,
          userId: 'cust-1',
          ttlMinutes: 5,
          maxConcurrentLocks: 6,
          dbOverride: db,
          nowMillis: baseTime
        })
      ).rejects.toMatchObject({ status: 409 });

      // Renewing an already-held seat (seat 1) still succeeds and does not increase count
      const renewed = await lockSeatFirestore({
        tripId,
        seatNumber: 1,
        userId: 'cust-1',
        ttlMinutes: 5,
        maxConcurrentLocks: 6,
        dbOverride: db,
        nowMillis: baseTime + 30_000
      });
      expect(renewed.locked).toBe(true);

      // Still cannot lock seat 7 after renewal
      await expect(
        lockSeatFirestore({
          tripId,
          seatNumber: 7,
          userId: 'cust-1',
          ttlMinutes: 5,
          maxConcurrentLocks: 6,
          dbOverride: db,
          nowMillis: baseTime + 30_000
        })
      ).rejects.toMatchObject({ status: 409 });
    });

    it('enforces concurrent lock limit under parallel Promise.all bursts without race-condition bypass', async () => {
      const db = createConcurrentMemoryDb();
      const seatNumbers = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

      const results = await Promise.allSettled(
        seatNumbers.map((seatNumber) =>
          lockSeatFirestore({
            tripId,
            seatNumber,
            userId: 'burst-cust',
            ttlMinutes: 5,
            maxConcurrentLocks: 6,
            dbOverride: db,
            nowMillis: baseTime
          })
        )
      );

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      expect(fulfilled.length).toBe(6);
      expect(rejected.length).toBe(4);
      rejected.forEach((r) => expect(r.reason.status).toBe(409));
    });

    it('does not count released or expired locks against the concurrent lock limit', async () => {
      const db = createConcurrentMemoryDb();
      for (let seat = 1; seat <= 6; seat++) {
        await lockSeatFirestore({
          tripId,
          seatNumber: seat,
          userId: 'cust-rel',
          ttlMinutes: 5,
          maxConcurrentLocks: 6,
          dbOverride: db,
          nowMillis: baseTime
        });
      }

      // Release seat 3 -> user now holds 5 active locks and can lock seat 7
      await releaseSeatLockFirestore({ tripId, seatNumber: 3, userId: 'cust-rel', dbOverride: db });
      const lock7 = await lockSeatFirestore({
        tripId,
        seatNumber: 7,
        userId: 'cust-rel',
        ttlMinutes: 5,
        maxConcurrentLocks: 6,
        dbOverride: db,
        nowMillis: baseTime
      });
      expect(lock7.locked).toBe(true);

      // Advance past 5-minute TTL -> all previous locks expired, user can hold 6 new seats (11..16)
      const afterTtl = baseTime + 6 * 60 * 1000;
      for (let seat = 11; seat <= 16; seat++) {
        const res = await lockSeatFirestore({
          tripId,
          seatNumber: seat,
          userId: 'cust-rel',
          ttlMinutes: 5,
          maxConcurrentLocks: 6,
          dbOverride: db,
          nowMillis: afterTtl
        });
        expect(res.locked).toBe(true);
      }
    });

    it('supports all 21 concurrent locks when admin increases maxConcurrentLocksPerUser to 21', async () => {
      const db = createConcurrentMemoryDb();
      for (let seat = 1; seat <= 21; seat++) {
        const res = await lockSeatFirestore({
          tripId,
          seatNumber: seat,
          userId: 'group-cust',
          ttlMinutes: 5,
          maxConcurrentLocks: 21,
          dbOverride: db,
          nowMillis: baseTime
        });
        expect(res.locked).toBe(true);
      }
      const userRegistry = db._store.get(`userTripLocks/${tripId}_group-cust`);
      expect(Object.keys(userRegistry.locks)).toHaveLength(21);
    });

    it('enforces configured maxConcurrentLocksPerUser on HTTP POST /api/seats/lock', async () => {
      vi.spyOn(auth, 'verifyIdToken').mockResolvedValue({
        uid: 'http-lock-customer',
        email: 'lock@example.test',
        email_verified: true
      });
      vi.spyOn(firestoreService, 'getAdminSettingsFirestore').mockResolvedValue({
        ...defaultAdminSettings,
        maxConcurrentLocksPerUser: 6,
        maxPassengersPerBooking: 21
      });
      vi.spyOn(firestoreService, 'getActiveTripFirestore').mockResolvedValue({
        id: tripId,
        bookingOpen: true
      });
      const lockSpy = vi.spyOn(firestoreService, 'lockSeatFirestore').mockRejectedValue(
        new firestoreService.FirestoreError(409, 'You can hold at most 6 seats at a time.')
      );

      const response = await request(app)
        .post('/api/seats/lock')
        .set('Origin', 'http://localhost:5173')
        .set('Authorization', 'Bearer token')
        .send({ seatNumber: 7 });

      expect(lockSpy).toHaveBeenCalledWith(expect.objectContaining({ maxConcurrentLocks: 6 }));
      expect(response.status).toBe(409);
      expect(response.body.message).toBe('You can hold at most 6 seats at a time.');
    });
  });

  describe('Finding #4: Production security headers and Content Security Policy', () => {
    it('configures complete production security headers and strict compatible CSP in netlify.toml', () => {
      const toml = readFileSync(new URL('../../netlify.toml', import.meta.url), 'utf8');

      expect(toml).toContain('[[headers]]');
      expect(toml).toContain('X-Content-Type-Options = "nosniff"');
      expect(toml).toContain('X-Frame-Options = "DENY"');
      expect(toml).toContain('Referrer-Policy = "strict-origin-when-cross-origin"');
      expect(toml).toContain('Permissions-Policy = "camera=(self)');
      expect(toml).toContain('Strict-Transport-Security =');

      const cspMatch = toml.match(/Content-Security-Policy\s*=\s*"([^"]+)"/);
      expect(cspMatch).not.toBeNull();
      const csp = cspMatch[1];

      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("base-uri 'self'");
      expect(csp).toContain("form-action 'self'");
      expect(csp).not.toContain('unsafe-eval');
      // script-src must NOT contain unsafe-inline
      const scriptSrc = csp.match(/script-src\s+([^;]+)/)?.[1] || '';
      expect(scriptSrc).not.toContain('unsafe-inline');
      // Preserve Firebase Auth, Google Sign-In, Google Fonts, Unsplash, and QR data URLs
      expect(scriptSrc).toContain('https://apis.google.com');
      expect(scriptSrc).toContain('https://www.gstatic.com');
      expect(csp).toContain('https://fonts.googleapis.com');
      expect(csp).toContain('https://fonts.gstatic.com');
      expect(csp).toContain('https://images.unsplash.com');
      expect(csp).toContain('https://identitytoolkit.googleapis.com');
      expect(csp).toContain('https://accounts.google.com');
    });

    it('emits standard security headers on Express API endpoints', async () => {
      const res = await request(app).get('/api/health');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
      expect(res.headers['x-powered-by']).toBeUndefined();
    });
  });

  describe('Finding #5: Public ticket verification PII minimization', () => {
    it('maskPassengerName masks all multi-character words consistently without revealing full names', () => {
      expect(maskPassengerName('Prasanna Kumar')).toBe('Pr*** Ku***');
      expect(maskPassengerName('Scanner Passenger 1')).toBe('Sc*** Pa*** *');
      expect(maskPassengerName('Jo Li')).toBe('J* L*');
      expect(maskPassengerName('A')).toBe('*');
      expect(maskPassengerName('')).toBe('Passenger');
      expect(maskPassengerName(null)).toBe('Passenger');
    });

    it('GET /api/tickets/verify/:token returns masked passenger names without raw ticketId or contact/identity PII', async () => {
      const rawToken = 'public-verify-opaque-token-1234567890';
      const tokenHash = hashToken(rawToken);
      const fakeBooking = {
        id: 'MK-MIN-VERIFY',
        reference: 'MK-MIN-VERIFY',
        userId: 'cust-secret-uid',
        tripId: CANONICAL_TRIP_ID,
        status: BookingStatusEnum.CONFIRMED,
        createdAt: new Date('2026-11-28T06:00:00.000Z'),
        seats: [2, 1],
        passengers: [
          {
            fullName: 'Prasanna Kumar',
            email: 'prasanna@example.test',
            phone: '+919876543210',
            address: 'Secret Home Address',
            emergencyName: 'Emergency Contact',
            emergencyPhone: '+919999999999',
            aadhaarEncrypted: 'v1:iv:tag:cipher',
            seatNumber: 1
          },
          {
            fullName: 'Taylor Example',
            email: 'taylor@example.test',
            phone: '+919111111111',
            address: 'Another Address',
            seatNumber: 2
          }
        ],
        payment: { status: PaymentStatusEnum.VERIFIED },
        ticket: { id: rawToken, issuedAt: new Date(), revokedAt: null }
      };

      vi.spyOn(firestore, 'collection').mockImplementation((name) => {
        if (name === 'ticketTokens') {
          return {
            doc: (id) => ({
              get: async () => ({
                exists: id === tokenHash,
                data: () => ({ ticketId: rawToken, bookingReference: 'MK-MIN-VERIFY' })
              })
            })
          };
        }
        if (name === 'bookings') {
          return {
            doc: (id) => ({
              get: async () => ({
                exists: id === 'MK-MIN-VERIFY',
                data: () => fakeBooking
              })
            })
          };
        }
        return { doc: () => ({ get: async () => ({ exists: false }) }) };
      });

      const res = await request(app).get(`/api/tickets/verify/${encodeURIComponent(rawToken)}`);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body.valid).toBe(true);
      expect(res.body.reference).toBe('MK-MIN-VERIFY');
      expect(res.body.status).toBe('CONFIRMED');
      expect(res.body.paymentStatus).toBe('Payment Verified');
      expect(res.body.seats).toEqual([1, 2]);

      // Must NOT echo secret token or internal identifiers
      expect(res.body).not.toHaveProperty('ticketId');
      expect(res.body).not.toHaveProperty('userId');
      expect(res.body).not.toHaveProperty('tripId');
      expect(res.body).not.toHaveProperty('payment');

      // Passenger names masked, zero contact/identity fields
      expect(res.body.passengers).toEqual([
        { name: 'Pr*** Ku***', seatNumber: 1 },
        { name: 'Ta*** Ex***', seatNumber: 2 }
      ]);
      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('Prasanna');
      expect(serialized).not.toContain('Taylor');
      expect(serialized).not.toContain(rawToken);
      expect(serialized).not.toContain('prasanna@example.test');
      expect(serialized).not.toContain('9876543210');
      expect(serialized).not.toContain('Secret Home Address');
      expect(serialized).not.toContain('aadhaar');
    });

    it('rejects invalid or unconfirmed ticket tokens publicly with 404 while admin scan preserves full details', async () => {
      const rawToken = 'revoked-or-missing-token';
      vi.spyOn(firestore, 'collection').mockImplementation(() => ({
        doc: () => ({ get: async () => ({ exists: false }) }),
        where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }) })
      }));

      const missingRes = await request(app).get(`/api/tickets/verify/${rawToken}`);
      expect(missingRes.status).toBe(404);

      // Admin scanning endpoint retains full details for authorized admins
      vi.spyOn(auth, 'verifyIdToken').mockResolvedValue({
        uid: 'admin-scan-uid',
        email: 'admin@mkjourneys.com',
        name: 'MK Admin',
        admin: true,
        role: 'ADMIN',
        email_verified: true
      });
      const adminBooking = {
        id: 'MK-ADMINSCAN1',
        reference: 'MK-ADMINSCAN1',
        status: BookingStatusEnum.CONFIRMED,
        createdAt: new Date('2026-11-28T06:00:00.000Z'),
        passengers: [
          {
            fullName: 'Prasanna Kumar',
            email: 'prasanna@example.test',
            phone: '+919876543210',
            address: 'Admin Visible Address',
            emergencyName: 'Emergency Contact',
            emergencyPhone: '+919999999999',
            seatNumber: 1
          }
        ],
        payment: { status: PaymentStatusEnum.VERIFIED, verifiedAt: new Date() },
        ticket: { id: 'admin-scan-tok', issuedAt: new Date(), revokedAt: null }
      };
      vi.spyOn(firestore, 'collection').mockImplementation((name) => {
        if (name === 'admins') {
          return { doc: () => ({ get: async () => ({ exists: true, data: () => ({ active: true, role: 'ADMIN', name: 'MK Admin' }) }) }) };
        }
        if (name === 'bookings') {
          return { doc: () => ({ get: async () => ({ exists: true, data: () => adminBooking }) }) };
        }
        if (name === 'adminActivityLogs') {
          return {
            doc: () => ({ id: 'log-1', set: async () => {} }),
            where: () => ({ where: () => ({ get: async () => ({ empty: true, docs: [] }) }) })
          };
        }
        return { doc: () => ({ get: async () => ({ exists: false }) }) };
      });

      const adminRes = await request(app)
        .post('/api/admin/tickets/verify')
        .set('Origin', 'http://localhost:5173')
        .set('Authorization', 'Bearer admin-token')
        .send({ reference: 'MK-ADMINSCAN1' });

      expect(adminRes.status).toBe(200);
      expect(adminRes.body.result).toBe('VALID');
      expect(adminRes.body.booking.passengers[0]).toMatchObject({
        fullName: 'Prasanna Kumar',
        email: 'prasanna@example.test',
        phone: '+919876543210',
        address: 'Admin Visible Address',
        seatNumber: 1
      });
    });
  });
});
