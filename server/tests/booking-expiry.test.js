import { describe, expect, it } from 'vitest';
import {
  BookingStatusEnum,
  PaymentStatusEnum,
  createBookingFirestore,
  getActiveSeatReservationsFirestore,
  isBookingEligibleForPendingExpiry,
  lockSeatFirestore,
  reconcileExpiredPendingBookingFirestore,
  updateAdminBookingStatusFirestore,
  updateAdminPaymentStatusFirestore
} from '../src/firestoreService.js';
import { adminSettingsSchema, defaultAdminSettings, CANONICAL_TRIP_ID } from '../src/settingsSchema.js';

/**
 * Isolated, in-memory transactional Firestore engine supporting subcollections,
 * dot-notation field updates, query filtering, and optimistic concurrency conflict retries.
 */
function createInMemoryFirestoreDb() {
  const store = new Map();
  const versions = new Map();

  const clone = (val) => {
    if (val === null || val === undefined) return val;
    if (val instanceof Date) return new Date(val.getTime());
    if (typeof val.toDate === 'function') {
      const d = val.toDate();
      return {
        toDate: () => new Date(d.getTime()),
        toMillis: () => d.getTime()
      };
    }
    if (Array.isArray(val)) return val.map(clone);
    if (typeof val === 'object') {
      if (val.constructor?.name === 'FieldValue' || val._methodName === 'serverTimestamp') {
        return new Date();
      }
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = clone(v);
      }
      return out;
    }
    return val;
  };

  const applyDotUpdates = (target, updates) => {
    const next = clone(target || {});
    for (const [key, val] of Object.entries(updates)) {
      const parts = key.split('.');
      let cur = next;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = clone(val);
    }
    return next;
  };

  const makeRef = (path) => {
    const parts = path.split('/');
    return {
      path,
      id: parts[parts.length - 1],
      collection: (subName) => makeCollection(`${path}/${subName}`),
      get: async () => {
        const exists = store.has(path);
        return {
          exists,
          id: parts[parts.length - 1],
          ref: makeRef(path),
          data: () => (exists ? clone(store.get(path)) : undefined)
        };
      },
      set: async (data, opts = {}) => {
        const next = opts.merge && store.has(path) ? { ...store.get(path), ...clone(data) } : clone(data);
        store.set(path, next);
        versions.set(path, (versions.get(path) || 0) + 1);
      }
    };
  };

  const makeQuery = (prefix, filters = [], maxLimit = Infinity) => ({
    where: (field, op, value) => makeQuery(prefix, [...filters, { field, op, value }], maxLimit),
    limit: (n) => makeQuery(prefix, filters, n),
    get: async () => {
      const prefixWithSlash = `${prefix}/`;
      const docs = [];
      for (const [docPath, raw] of store.entries()) {
        if (!docPath.startsWith(prefixWithSlash)) continue;
        const remainder = docPath.slice(prefixWithSlash.length);
        if (remainder.includes('/')) continue;

        let matched = true;
        for (const { field, op, value } of filters) {
          const val = raw[field];
          if (op === '==' && val !== value) matched = false;
          if (op === 'in' && (!Array.isArray(value) || !value.includes(val))) matched = false;
        }
        if (matched) {
          const id = remainder;
          docs.push({
            id,
            exists: true,
            ref: makeRef(docPath),
            data: () => clone(raw)
          });
          if (docs.length >= maxLimit) break;
        }
      }
      return { empty: docs.length === 0, size: docs.length, docs, forEach: (fn) => docs.forEach(fn) };
    }
  });

  const makeCollection = (prefix) => ({
    id: prefix.split('/').pop(),
    doc: (id) => makeRef(`${prefix}/${id}`),
    where: (field, op, value) => makeQuery(prefix, [{ field, op, value }]),
    get: () => makeQuery(prefix).get()
  });

  let txLock = Promise.resolve();
  const serialize = async (fn) => {
    const prev = txLock;
    let release;
    txLock = new Promise((r) => { release = r; });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  return {
    _store: store,
    collection: (name) => makeCollection(name),
    runTransaction: async (callback) => {
      const readVersions = new Map();
      const pendingOps = [];
      const transaction = {
        get: async (refOrQuery) => {
          // Slight yield to let concurrent callers race if testing concurrency
          await Promise.resolve();
          if (typeof refOrQuery.path === 'string') {
            readVersions.set(refOrQuery.path, versions.get(refOrQuery.path) || 0);
            return refOrQuery.get();
          }
          return refOrQuery.get();
        },
        set: (ref, data, opts = {}) => pendingOps.push({ type: 'set', path: ref.path, data, opts }),
        update: (ref, data) => pendingOps.push({ type: 'update', path: ref.path, data }),
        delete: (ref) => pendingOps.push({ type: 'delete', path: ref.path })
      };

      const result = await callback(transaction);

      return serialize(async () => {
        for (const [docPath, expectedVersion] of readVersions.entries()) {
          if ((versions.get(docPath) || 0) !== expectedVersion) {
            throw new Error(`Transaction conflict on ${docPath}`);
          }
        }
        for (const op of pendingOps) {
          if (op.type === 'set') {
            const next = op.opts.merge && store.has(op.path)
              ? { ...store.get(op.path), ...clone(op.data) }
              : clone(op.data);
            store.set(op.path, next);
          } else if (op.type === 'update') {
            store.set(op.path, applyDotUpdates(store.get(op.path), op.data));
          } else if (op.type === 'delete') {
            store.delete(op.path);
          }
          versions.set(op.path, (versions.get(op.path) || 0) + 1);
        }
        return result;
      });
    }
  };
}

describe('Unpaid PENDING Booking Expiry & Atomic Seat Release (Finding #2)', () => {
  const tripId = CANONICAL_TRIP_ID;
  const baseTime = new Date('2026-11-28T10:00:00.000Z').getTime();

  const makePassenger = (seatNumber, tag = 'a') => ({
    seatNumber,
    fullName: `Passenger ${tag} ${seatNumber}`,
    email: `passenger.${tag}.${seatNumber}@example.test`,
    phone: `+91987654321${seatNumber % 10}`,
    address: '123 Test Street, Chennai',
    emergencyName: 'Emergency Contact',
    emergencyPhone: '+919876500000'
  });

  it('configures default 120-minute pendingBookingExpiryMinutes safely without breaking strict settings validation', () => {
    expect(defaultAdminSettings.pendingBookingExpiryMinutes).toBe(120);
    const { pendingBookingExpiryMinutes: _omitted, ...legacyPayload } = defaultAdminSettings;
    const parsed = adminSettingsSchema.safeParse(legacyPayload);
    expect(parsed.success).toBe(true);
    expect(parsed.data.pendingBookingExpiryMinutes).toBe(120);
  });

  it('isBookingEligibleForPendingExpiry strictly protects non-pending, reported, verified, confirmed and legacy bookings', () => {
    const past = new Date(baseTime - 1000);
    const future = new Date(baseTime + 60_000);

    expect(isBookingEligibleForPendingExpiry({
      status: BookingStatusEnum.PENDING,
      payment: { status: PaymentStatusEnum.PENDING },
      pendingExpiresAt: past
    }, baseTime)).toBe(true);

    // Unexpired
    expect(isBookingEligibleForPendingExpiry({
      status: BookingStatusEnum.PENDING,
      payment: { status: PaymentStatusEnum.PENDING },
      pendingExpiresAt: future
    }, baseTime)).toBe(false);

    // Historical booking lacking pendingExpiresAt
    expect(isBookingEligibleForPendingExpiry({
      status: BookingStatusEnum.PENDING,
      payment: { status: PaymentStatusEnum.PENDING }
    }, baseTime)).toBe(false);

    // Protected payment / booking statuses
    for (const paymentStatus of [
      PaymentStatusEnum.INSTRUCTIONS_SENT,
      PaymentStatusEnum.REPORTED,
      PaymentStatusEnum.VERIFIED,
      PaymentStatusEnum.REFUND_PENDING,
      PaymentStatusEnum.REFUNDED
    ]) {
      expect(isBookingEligibleForPendingExpiry({
        status: BookingStatusEnum.PENDING,
        payment: { status: paymentStatus },
        pendingExpiresAt: past
      }, baseTime)).toBe(false);
    }

    for (const status of [
      BookingStatusEnum.UNDER_REVIEW,
      BookingStatusEnum.CONFIRMED,
      BookingStatusEnum.CANCELLATION_REQUESTED,
      BookingStatusEnum.CANCELLED,
      BookingStatusEnum.REJECTED,
      BookingStatusEnum.REFUND_PENDING,
      BookingStatusEnum.REFUNDED
    ]) {
      expect(isBookingEligibleForPendingExpiry({
        status,
        payment: { status: PaymentStatusEnum.PENDING },
        pendingExpiresAt: past
      }, baseTime)).toBe(false);
    }
  });

  it('sets pendingExpiresAt on newly created bookings and releases all multi-passenger seats atomically when expired', async () => {
    const db = createInMemoryFirestoreDb();

    // Customer A locks seats 4 and 5 at t = 0
    await lockSeatFirestore({ tripId, seatNumber: 4, userId: 'cust-A', ttlMinutes: 5, dbOverride: db, nowMillis: baseTime });
    await lockSeatFirestore({ tripId, seatNumber: 5, userId: 'cust-A', ttlMinutes: 5, dbOverride: db, nowMillis: baseTime });

    // Customer A creates an unpaid PENDING booking with default 120-minute expiry
    const created = await createBookingFirestore({
      customerUid: 'cust-A',
      customerEmail: 'cust.a@example.test',
      customerName: 'Customer A',
      customerPhone: '+919876543210',
      tripId,
      seats: [4, 5],
      passengers: [makePassenger(4, 'a'), makePassenger(5, 'a')],
      idempotencyKey: 'idem-cust-a-multi-1234',
      whatsappConsent: false,
      pendingBookingExpiryMinutes: 120,
      dbOverride: db,
      nowMillis: baseTime
    });

    const bookingDoc = db._store.get(`bookings/${created.booking.reference}`);
    expect(bookingDoc.status).toBe(BookingStatusEnum.PENDING);
    expect(bookingDoc.pendingExpiresAt.toMillis()).toBe(baseTime + 120 * 60 * 1000);
    expect(db._store.get(`seatReservations/${tripId}_4`).pendingExpiresAt.toMillis()).toBe(baseTime + 120 * 60 * 1000);
    expect(db._store.get(`seatReservations/${tripId}_5`).pendingExpiresAt.toMillis()).toBe(baseTime + 120 * 60 * 1000);

    // At t = 119 minutes (not yet expired): Customer B CANNOT lock seat 4
    const beforeExpiry = baseTime + 119 * 60 * 1000;
    await expect(
      lockSeatFirestore({ tripId, seatNumber: 4, userId: 'cust-B', ttlMinutes: 5, dbOverride: db, nowMillis: beforeExpiry })
    ).rejects.toThrow(/already been requested or booked/i);

    // At t = 121 minutes (expired): Customer B locks seat 4 -> atomically expires booking AND releases BOTH seats 4 & 5
    const afterExpiry = baseTime + 121 * 60 * 1000;
    const lockRes = await lockSeatFirestore({
      tripId,
      seatNumber: 4,
      userId: 'cust-B',
      ttlMinutes: 5,
      dbOverride: db,
      nowMillis: afterExpiry
    });
    expect(lockRes.locked).toBe(true);

    // Expired booking was transitioned atomically with clear reason
    const expiredBooking = db._store.get(`bookings/${created.booking.reference}`);
    expect(expiredBooking.status).toBe(BookingStatusEnum.CANCELLED);
    expect(expiredBooking.expiryReason).toBe('UNPAID_PENDING_TIMEOUT');
    expect(db._store.has(`seatReservations/${tripId}_4`)).toBe(false);
    expect(db._store.has(`seatReservations/${tripId}_5`)).toBe(false);

    // Customer B can also lock seat 5 and complete a fresh booking
    await lockSeatFirestore({ tripId, seatNumber: 5, userId: 'cust-B', ttlMinutes: 5, dbOverride: db, nowMillis: afterExpiry });
    const bookingB = await createBookingFirestore({
      customerUid: 'cust-B',
      customerEmail: 'cust.b@example.test',
      customerName: 'Customer B',
      customerPhone: '+919999999999',
      tripId,
      seats: [4, 5],
      passengers: [makePassenger(4, 'b'), makePassenger(5, 'b')],
      idempotencyKey: 'idem-cust-b-multi-5678',
      whatsappConsent: false,
      dbOverride: db,
      nowMillis: afterExpiry
    });
    expect(bookingB.booking.status).toBe(BookingStatusEnum.PENDING);
  });

  it('never expires bookings with payment REPORTED, UNDER_REVIEW, CONFIRMED+VERIFIED, or historical bookings without pendingExpiresAt', async () => {
    const db = createInMemoryFirestoreDb();
    const afterExpiry = baseTime + 300 * 60 * 1000;

    // Seed 4 protected bookings whose original pendingExpiresAt (or missing) is in the past
    const scenarios = [
      { ref: 'MK-REPORTED', seat: 10, status: BookingStatusEnum.PENDING, paymentStatus: PaymentStatusEnum.REPORTED, hasExp: true },
      { ref: 'MK-REVIEW', seat: 11, status: BookingStatusEnum.UNDER_REVIEW, paymentStatus: PaymentStatusEnum.PENDING, hasExp: true },
      { ref: 'MK-CONFIRMED', seat: 12, status: BookingStatusEnum.CONFIRMED, paymentStatus: PaymentStatusEnum.VERIFIED, hasExp: true },
      { ref: 'MK-HISTORICAL', seat: 13, status: BookingStatusEnum.PENDING, paymentStatus: PaymentStatusEnum.PENDING, hasExp: false }
    ];

    for (const s of scenarios) {
      const exp = s.hasExp ? new Date(baseTime + 120 * 60 * 1000) : undefined;
      await db.collection('bookings').doc(s.ref).set({
        id: s.ref,
        reference: s.ref,
        userId: 'cust-orig',
        tripId,
        status: s.status,
        ...(exp ? { pendingExpiresAt: exp } : {}),
        seats: [s.seat],
        passengers: [makePassenger(s.seat, s.ref)],
        payment: { status: s.paymentStatus }
      });
      await db.collection('seatReservations').doc(`${tripId}_${s.seat}`).set({
        tripId,
        seatNumber: s.seat,
        bookingReference: s.ref,
        userId: 'cust-orig',
        ...(exp ? { pendingExpiresAt: exp } : {})
      });
    }

    // Reconcile and verify reservations remain active
    const activeMap = await getActiveSeatReservationsFirestore(tripId, { dbOverride: db, nowMillis: afterExpiry });
    expect(activeMap.has(10)).toBe(true);
    expect(activeMap.has(11)).toBe(true);
    expect(activeMap.has(12)).toBe(true);
    expect(activeMap.has(13)).toBe(true);

    // Another customer cannot lock any of these protected seats
    for (const s of scenarios) {
      await expect(
        lockSeatFirestore({ tripId, seatNumber: s.seat, userId: 'cust-intruder', ttlMinutes: 5, dbOverride: db, nowMillis: afterExpiry })
      ).rejects.toThrow(/already been requested or booked/i);
      expect(db._store.get(`bookings/${s.ref}`).status).toBe(s.status);
    }
  });

  it('prevents race conditions between concurrent admin payment approval/review and expiry reconciliation', async () => {
    const db = createInMemoryFirestoreDb();
    await lockSeatFirestore({ tripId, seatNumber: 7, userId: 'cust-A', ttlMinutes: 5, dbOverride: db, nowMillis: baseTime });
    const created = await createBookingFirestore({
      customerUid: 'cust-A',
      customerEmail: 'cust.a@example.test',
      customerName: 'Customer A',
      customerPhone: '+919876543210',
      tripId,
      seats: [7],
      passengers: [makePassenger(7, 'race')],
      idempotencyKey: 'idem-race-check-1234',
      whatsappConsent: false,
      pendingBookingExpiryMinutes: 120,
      dbOverride: db,
      nowMillis: baseTime
    });
    const ref = created.booking.reference;
    const afterExpiry = baseTime + 125 * 60 * 1000;

    // Concurrent race: admin marks payment REPORTED while expiry reconciliation runs at the exact same moment
    const [paymentRes, expiryRes] = await Promise.allSettled([
      updateAdminPaymentStatusFirestore({
        reference: ref,
        status: PaymentStatusEnum.INSTRUCTIONS_SENT,
        adminId: 'admin-1',
        adminName: 'Admin',
        dbOverride: db
      }),
      reconcileExpiredPendingBookingFirestore(ref, afterExpiry, { dbOverride: db })
    ]);

    const finalBooking = db._store.get(`bookings/${ref}`);
    // Either payment transition won (booking stays PENDING/INSTRUCTIONS_SENT & seat stays reserved),
    // OR expiry won (booking becomes CANCELLED & payment transition rejected with conflict). Never inconsistent!
    if (finalBooking.status === BookingStatusEnum.PENDING) {
      expect(paymentRes.status).toBe('fulfilled');
      expect(finalBooking.payment.status).toBe(PaymentStatusEnum.INSTRUCTIONS_SENT);
      expect(db._store.has(`seatReservations/${tripId}_7`)).toBe(true);
    } else {
      expect(finalBooking.status).toBe(BookingStatusEnum.CANCELLED);
      expect(db._store.has(`seatReservations/${tripId}_7`)).toBe(false);
    }
  });

  it('handles concurrent expiry attempts on the same booking without corrupting availability', async () => {
    const db = createInMemoryFirestoreDb();
    await lockSeatFirestore({ tripId, seatNumber: 1, userId: 'cust-A', ttlMinutes: 5, dbOverride: db, nowMillis: baseTime });
    await lockSeatFirestore({ tripId, seatNumber: 2, userId: 'cust-A', ttlMinutes: 5, dbOverride: db, nowMillis: baseTime });
    const created = await createBookingFirestore({
      customerUid: 'cust-A',
      customerEmail: 'cust.a@example.test',
      customerName: 'Customer A',
      customerPhone: '+919876543210',
      tripId,
      seats: [1, 2],
      passengers: [makePassenger(1, 'conc'), makePassenger(2, 'conc')],
      idempotencyKey: 'idem-conc-expire-9999',
      whatsappConsent: false,
      pendingBookingExpiryMinutes: 120,
      dbOverride: db,
      nowMillis: baseTime
    });
    const afterExpiry = baseTime + 130 * 60 * 1000;

    // Customer B & Customer C simultaneously inspect seat map / reconcile expired booking
    const results = await Promise.allSettled([
      reconcileExpiredPendingBookingFirestore(created.booking.reference, afterExpiry, { dbOverride: db }),
      reconcileExpiredPendingBookingFirestore(created.booking.reference, afterExpiry, { dbOverride: db }),
      getActiveSeatReservationsFirestore(tripId, { dbOverride: db, nowMillis: afterExpiry })
    ]);

    expect(results[2].status).toBe('fulfilled');
    const activeAfter = await getActiveSeatReservationsFirestore(tripId, { dbOverride: db, nowMillis: afterExpiry });
    expect(activeAfter.size).toBe(0);
    expect(db._store.get(`bookings/${created.booking.reference}`).status).toBe(BookingStatusEnum.CANCELLED);
  });
});
