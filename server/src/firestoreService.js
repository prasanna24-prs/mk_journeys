import crypto from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { firestore } from './firebase.js';
import { bookingReference, newOpaqueToken, hashToken } from './utils.js';
import { config } from './config.js';
import { adminSettingsSchema, defaultAdminSettings, CANONICAL_TRIP_ID, SEAT_LAYOUT } from './settingsSchema.js';

export function getPassengerDeterministicId(passenger) {
  if (!passenger) return null;
  const secret = config.passengerReservationSecret;
  if (!secret || secret.length < 32) {
    throw new FirestoreError(500, 'Passenger reservation service is unavailable: PASSENGER_RESERVATION_SECRET is not configured or is insufficient.');
  }
  const email = typeof passenger.email === 'string' ? passenger.email.trim().toLowerCase() : '';
  const phone = typeof passenger.phone === 'string' ? passenger.phone.replace(/\D/g, '') : '';
  const aadhaar = typeof passenger.aadhaarNumber === 'string' ? passenger.aadhaarNumber.trim() : '';

  let key = '';
  if (email) {
    key = `email:${email}`;
  } else if (phone) {
    key = `phone:${phone}`;
  } else if (aadhaar) {
    key = `aadhaar:${aadhaar}`;
  } else {
    return null;
  }

  return crypto.createHmac('sha256', secret).update(key).digest('hex');
}

export class FirestoreError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'FirestoreError';
    this.status = status;
  }
}

export function guardTestWrites(operation = 'Firestore write') {
  if (process.env.NODE_ENV === 'test' && !process.env.FIRESTORE_EMULATOR_HOST) {
    throw new FirestoreError(
      500,
      `[EMULATOR SAFETY GUARD] Refusing ${operation}: automated tests must not write to live Firebase project "mk-journeys-5cf75" without FIRESTORE_EMULATOR_HOST configured.`
    );
  }
}

function getDb() {
  if (!firestore) {
    throw new FirestoreError(503, 'Database service is temporarily unavailable. Cloud Firestore is not initialized.');
  }
  return firestore;
}

export const BookingStatusEnum = {
  PENDING: 'PENDING',
  UNDER_REVIEW: 'UNDER_REVIEW',
  CONFIRMED: 'CONFIRMED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
  CANCELLATION_REQUESTED: 'CANCELLATION_REQUESTED',
  REFUND_PENDING: 'REFUND_PENDING',
  REFUNDED: 'REFUNDED'
};

export const PaymentStatusEnum = {
  PENDING: 'PENDING',
  INSTRUCTIONS_SENT: 'INSTRUCTIONS_SENT',
  REPORTED: 'REPORTED',
  VERIFIED: 'VERIFIED',
  REFUND_PENDING: 'REFUND_PENDING',
  REFUNDED: 'REFUNDED'
};

export const paymentTransitions = {
  PENDING: [PaymentStatusEnum.INSTRUCTIONS_SENT, PaymentStatusEnum.REPORTED],
  INSTRUCTIONS_SENT: [PaymentStatusEnum.REPORTED, PaymentStatusEnum.VERIFIED],
  REPORTED: [PaymentStatusEnum.INSTRUCTIONS_SENT, PaymentStatusEnum.VERIFIED],
  VERIFIED: [PaymentStatusEnum.REFUND_PENDING, PaymentStatusEnum.REFUNDED],
  REFUND_PENDING: [PaymentStatusEnum.VERIFIED, PaymentStatusEnum.REFUNDED],
  REFUNDED: []
};

export const bookingTransitions = {
  PENDING: [BookingStatusEnum.UNDER_REVIEW, BookingStatusEnum.CONFIRMED, BookingStatusEnum.REJECTED, BookingStatusEnum.CANCELLED],
  UNDER_REVIEW: [BookingStatusEnum.CONFIRMED, BookingStatusEnum.REJECTED, BookingStatusEnum.CANCELLED],
  CONFIRMED: [BookingStatusEnum.CANCELLATION_REQUESTED, BookingStatusEnum.CANCELLED, BookingStatusEnum.REFUND_PENDING],
  CANCELLATION_REQUESTED: [BookingStatusEnum.CONFIRMED, BookingStatusEnum.CANCELLED, BookingStatusEnum.REFUND_PENDING],
  REJECTED: [],
  CANCELLED: [BookingStatusEnum.REFUND_PENDING],
  REFUND_PENDING: [BookingStatusEnum.REFUNDED],
  REFUNDED: []
};

function normalizeDate(val) {
  if (!val) return null;
  if (val instanceof Date) return val;
  if (typeof val.toDate === 'function') return val.toDate();
  if (typeof val === 'number') return new Date(val);
  if (typeof val === 'string') return new Date(val);
  return null;
}

/**
 * Determines whether a booking is an unpaid PENDING booking whose hold window has elapsed.
 * Never returns true for historical bookings lacking pendingExpiresAt, payment-reported/verified
 * bookings, under-review bookings, or confirmed/cancelled bookings.
 */
export function isBookingEligibleForPendingExpiry(bookingData, nowMillis = Date.now()) {
  if (!bookingData || bookingData.status !== BookingStatusEnum.PENDING) return false;
  const paymentStatus = bookingData.payment?.status || PaymentStatusEnum.PENDING;
  if (paymentStatus !== PaymentStatusEnum.PENDING) return false;
  if (bookingData.ticket?.id && !bookingData.ticket?.revokedAt) return false;
  const pendingExpDate = normalizeDate(bookingData.pendingExpiresAt);
  if (!pendingExpDate || Number.isNaN(pendingExpDate.getTime())) return false;
  return pendingExpDate.getTime() <= nowMillis;
}

/**
 * Reads all seatReservations and tripPassengerReservations tied to an expired booking
 * before any writes occur inside a Firestore transaction.
 */
async function collectExpiredBookingCleanupInTransaction(db, transaction, bookingSnap, alreadyReadDocs = new Map()) {
  const b = bookingSnap.data() || {};
  const bookingReference = b.reference || bookingSnap.id;
  const tripId = b.tripId || CANONICAL_TRIP_ID;

  const readDoc = async (ref) => {
    if (alreadyReadDocs.has(ref.path)) return alreadyReadDocs.get(ref.path);
    const snap = await transaction.get(ref);
    alreadyReadDocs.set(ref.path, snap);
    return snap;
  };

  const seatReservationRefs = [];
  const seatNums = Array.isArray(b.seats) ? b.seats : [];
  for (const seatNum of seatNums) {
    const resRef = db.collection('seatReservations').doc(`${tripId}_${seatNum}`);
    const resSnap = await readDoc(resRef);
    if (resSnap.exists && resSnap.data()?.bookingReference === bookingReference) {
      seatReservationRefs.push(resRef);
    }
  }

  const passengerReservationRefs = [];
  const passengersList = Array.isArray(b.passengers) ? b.passengers : [];
  for (const p of passengersList) {
    const pHash = getPassengerDeterministicId(p);
    if (pHash) {
      const passResRef = db.collection('tripPassengerReservations').doc(`${tripId}_${pHash}`);
      const passResSnap = await readDoc(passResRef);
      if (
        passResSnap.exists &&
        passResSnap.data()?.status === 'ACTIVE' &&
        passResSnap.data()?.bookingReference === bookingReference
      ) {
        passengerReservationRefs.push(passResRef);
      }
    }
  }

  return {
    bookingRef: bookingSnap.ref,
    bookingReference,
    seatReservationRefs,
    passengerReservationRefs
  };
}

function applyExpiredBookingCleanupInTransaction(transaction, cleanupPlan, nowMillis, skipDocPaths = new Set()) {
  transaction.update(cleanupPlan.bookingRef, {
    status: BookingStatusEnum.CANCELLED,
    expiryReason: 'UNPAID_PENDING_TIMEOUT',
    expiredAt: Timestamp.fromMillis(nowMillis),
    updatedAt: FieldValue.serverTimestamp()
  });

  for (const seatResRef of cleanupPlan.seatReservationRefs) {
    if (!skipDocPaths.has(seatResRef.path)) {
      transaction.delete(seatResRef);
    }
  }

  for (const passResRef of cleanupPlan.passengerReservationRefs) {
    if (!skipDocPaths.has(passResRef.path)) {
      transaction.set(passResRef, {
        status: 'RELEASED',
        releasedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
    }
  }
}

export async function reconcileExpiredPendingBookingFirestore(reference, nowMillis = Date.now(), options = {}) {
  const { dbOverride } = options || {};
  if (!dbOverride) guardTestWrites('Pending booking expiry reconciliation');
  const db = dbOverride || getDb();
  const bookingRef = db.collection('bookings').doc(reference);

  let expired = false;
  await db.runTransaction(async (transaction) => {
    const bookingSnap = await transaction.get(bookingRef);
    if (!bookingSnap.exists) return;

    const b = bookingSnap.data();
    if (!isBookingEligibleForPendingExpiry(b, nowMillis)) return;

    const cleanupPlan = await collectExpiredBookingCleanupInTransaction(db, transaction, bookingSnap);
    applyExpiredBookingCleanupInTransaction(transaction, cleanupPlan, nowMillis);
    expired = true;
  });

  return { expired, reference };
}

// -------------------------------------------------------------
// Customer Profile Operations
// -------------------------------------------------------------

export async function getOrCreateCustomerProfile(uid, defaultData = {}) {
  const db = getDb();
  const docRef = db.collection('customers').doc(uid);
  const docSnap = await docRef.get();

  if (docSnap.exists) {
    const data = docSnap.data();
    return {
      id: uid,
      name: data.name || '',
      email: data.email || defaultData.email || '',
      phone: data.phone || defaultData.phone || ''
    };
  }

  guardTestWrites('Customer profile creation');
  const newProfile = {
    uid,
    name: defaultData.name || '',
    email: defaultData.email || '',
    phone: defaultData.phone || '',
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  };
  await docRef.set(newProfile);

  return {
    id: uid,
    name: newProfile.name,
    email: newProfile.email,
    phone: newProfile.phone
  };
}

export async function updateCustomerProfile(uid, { name, phone }) {
  guardTestWrites('Customer profile update');
  const db = getDb();
  const docRef = db.collection('customers').doc(uid);
  const docSnap = await docRef.get();

  const updates = {
    name: name.trim(),
    phone: phone.trim(),
    updatedAt: FieldValue.serverTimestamp()
  };

  if (docSnap.exists) {
    await docRef.update(updates);
    const updated = docSnap.data();
    return {
      id: uid,
      name: updates.name,
      email: updated.email || '',
      phone: updates.phone
    };
  } else {
    updates.uid = uid;
    updates.email = '';
    updates.createdAt = FieldValue.serverTimestamp();
    await docRef.set(updates);
    return {
      id: uid,
      name: updates.name,
      email: '',
      phone: updates.phone
    };
  }
}

// -------------------------------------------------------------
// Seat Locking & Concurrency Protection
// -------------------------------------------------------------

export async function lockSeatFirestore({
  tripId,
  seatNumber,
  userId,
  ttlMinutes = 10,
  maxConcurrentLocks,
  maxPassengers = 6,
  dbOverride = null,
  nowMillis = Date.now()
}) {
  if (!dbOverride) guardTestWrites('Seat lock');
  const db = dbOverride || getDb();
  const lockLimit = Number.isInteger(maxConcurrentLocks)
    ? maxConcurrentLocks
    : (Number.isInteger(maxPassengers) ? maxPassengers : 6);
  const now = nowMillis;
  const expiresAtMillis = now + ttlMinutes * 60 * 1000;
  const expiresAtTimestamp = Timestamp.fromMillis(expiresAtMillis);

  const lockDocId = `${tripId}_${seatNumber}`;
  const lockRef = db.collection('seatLocks').doc(lockDocId);
  const reservationRef = db.collection('seatReservations').doc(lockDocId);
  const userTripLockRef = db.collection('userTripLocks').doc(`${tripId}_${userId}`);
  const seatRef = db.collection('trips').doc(tripId).collection('seats').doc(String(seatNumber));

  await db.runTransaction(async (transaction) => {
    // 1. Check if seat is already booked/reserved; atomically expire overdue unpaid PENDING booking if eligible
    let expiredCleanup = null;
    const reservationSnap = await transaction.get(reservationRef);
    if (reservationSnap.exists) {
      const resData = reservationSnap.data() || {};
      const bookingRef = resData.bookingReference ? db.collection('bookings').doc(resData.bookingReference) : null;
      const bookingSnap = bookingRef ? await transaction.get(bookingRef) : null;
      if (bookingSnap?.exists && isBookingEligibleForPendingExpiry(bookingSnap.data(), now)) {
        expiredCleanup = await collectExpiredBookingCleanupInTransaction(
          db,
          transaction,
          bookingSnap,
          new Map([[reservationRef.path, reservationSnap]])
        );
      } else {
        throw new FirestoreError(409, 'This seat has already been requested or booked.');
      }
    }

    // 2. Check seat availability if configured in Firestore trip
    const seatSnap = await transaction.get(seatRef);
    if (seatSnap.exists && seatSnap.data().enabled === false) {
      throw new FirestoreError(409, 'This seat is unavailable.');
    }

    // 3. Check existing seat lock
    const lockSnap = await transaction.get(lockRef);
    if (lockSnap.exists) {
      const lockData = lockSnap.data();
      const lockExpiresMillis = lockData.expiresAt ? (lockData.expiresAt.toMillis ? lockData.expiresAt.toMillis() : new Date(lockData.expiresAt).getTime()) : 0;
      if (lockExpiresMillis > now && lockData.userId !== userId) {
        throw new FirestoreError(409, 'This seat is temporarily held by another traveller.');
      }
    }

    // 4. Atomically inspect and prune userTripLocks registry
    const userTripLockSnap = await transaction.get(userTripLockRef);
    const existingLocks = userTripLockSnap.exists ? (userTripLockSnap.data()?.locks || {}) : {};
    const activeLocks = {};
    let activeHeldCount = 0;
    for (const [sKey, expVal] of Object.entries(existingLocks)) {
      const expNum = Number(expVal);
      if (expNum > now) {
        activeLocks[sKey] = expNum;
        activeHeldCount++;
      }
    }

    const thisSeatAlreadyHeld = Boolean(activeLocks[String(seatNumber)]);
    if (!thisSeatAlreadyHeld && activeHeldCount >= lockLimit) {
      throw new FirestoreError(409, `You can hold at most ${lockLimit} seat${lockLimit === 1 ? '' : 's'} at a time.`);
    }
    if (thisSeatAlreadyHeld && activeHeldCount > lockLimit) {
      throw new FirestoreError(409, `You can hold at most ${lockLimit} seat${lockLimit === 1 ? '' : 's'} at a time.`);
    }

    // 5. Atomic writes (after all reads)
    if (expiredCleanup) {
      applyExpiredBookingCleanupInTransaction(transaction, expiredCleanup, now);
    }

    activeLocks[String(seatNumber)] = expiresAtMillis;
    transaction.set(userTripLockRef, {
      tripId,
      userId,
      locks: activeLocks,
      updatedAt: FieldValue.serverTimestamp()
    });

    transaction.set(lockRef, {
      tripId,
      seatNumber,
      userId,
      createdAt: FieldValue.serverTimestamp(),
      expiresAt: expiresAtTimestamp
    });
  });

  return { locked: true, expiresAt: new Date(expiresAtMillis) };
}

export async function releaseSeatLockFirestore({ tripId, seatNumber, userId, dbOverride = null }) {
  if (!dbOverride) guardTestWrites('Seat lock release');
  const db = dbOverride || getDb();
  const lockDocId = `${tripId}_${seatNumber}`;
  const lockRef = db.collection('seatLocks').doc(lockDocId);
  const userTripLockRef = db.collection('userTripLocks').doc(`${tripId}_${userId}`);

  await db.runTransaction(async (transaction) => {
    const [lockSnap, userTripLockSnap] = await Promise.all([
      transaction.get(lockRef),
      transaction.get(userTripLockRef)
    ]);

    if (lockSnap.exists) {
      const data = lockSnap.data();
      if (data.userId === userId) {
        transaction.delete(lockRef);
      }
    }

    if (userTripLockSnap.exists) {
      const currentLocks = { ...(userTripLockSnap.data()?.locks || {}) };
      if (currentLocks[String(seatNumber)] !== undefined) {
        delete currentLocks[String(seatNumber)];
        transaction.set(userTripLockRef, {
          tripId,
          userId,
          locks: currentLocks,
          updatedAt: FieldValue.serverTimestamp()
        });
      }
    }
  });
}

export async function getActiveSeatLocksFirestore(tripId) {
  const db = getDb();
  const snap = await db.collection('seatLocks')
    .where('tripId', '==', tripId)
    .get();

  const now = Date.now();
  const locksMap = new Map();
  snap.forEach((doc) => {
    const data = doc.data();
    const expMillis = data.expiresAt ? (data.expiresAt.toMillis ? data.expiresAt.toMillis() : new Date(data.expiresAt).getTime()) : 0;
    if (expMillis > now) {
      locksMap.set(data.seatNumber, {
        seatNumber: data.seatNumber,
        userId: data.userId,
        expiresAt: data.expiresAt.toDate ? data.expiresAt.toDate() : new Date(data.expiresAt)
      });
    }
  });
  return locksMap;
}

export async function getActiveSeatReservationsFirestore(tripId, options = {}) {
  const { dbOverride = null, nowMillis = Date.now() } = options || {};
  const db = dbOverride || getDb();
  const snap = await db.collection('seatReservations')
    .where('tripId', '==', tripId)
    .get();

  const candidateDocs = [];
  const overdueRefs = new Set();

  snap.forEach((doc) => {
    const data = doc.data();
    candidateDocs.push(data);
    const pendingExp = normalizeDate(data.pendingExpiresAt);
    if (pendingExp && pendingExp.getTime() <= nowMillis && data.bookingReference) {
      overdueRefs.add(data.bookingReference);
    }
  });

  const expiredBookingRefs = new Set();
  const canMutateInEnv = dbOverride || !(process.env.NODE_ENV === 'test' && !process.env.FIRESTORE_EMULATOR_HOST);
  if (overdueRefs.size > 0 && canMutateInEnv) {
    const results = await Promise.all(
      Array.from(overdueRefs).map((ref) =>
        reconcileExpiredPendingBookingFirestore(ref, nowMillis, { dbOverride }).catch(() => ({ expired: false, reference: ref }))
      )
    );
    for (const res of results) {
      if (res?.expired && res.reference) {
        expiredBookingRefs.add(res.reference);
      }
    }
  }

  const reservationsMap = new Map();
  for (const data of candidateDocs) {
    if (data.bookingReference && expiredBookingRefs.has(data.bookingReference)) {
      continue;
    }
    reservationsMap.set(data.seatNumber, {
      seatNumber: data.seatNumber,
      bookingReference: data.bookingReference,
      userId: data.userId
    });
  }
  return reservationsMap;
}

// -------------------------------------------------------------
// Booking Creation & Transactional Integrity
// -------------------------------------------------------------

export async function createBookingFirestore({
  customerUid,
  customerEmail,
  customerName,
  customerPhone,
  tripId,
  seats,
  passengers,
  idempotencyKey,
  whatsappConsent,
  maxPassengers = 21,
  pendingBookingExpiryMinutes = 120,
  dbOverride = null,
  nowMillis: nowOverride = null
}) {
  if (!dbOverride) guardTestWrites('Booking creation');
  const db = dbOverride || getDb();
  const nowMillis = typeof nowOverride === 'number' ? nowOverride : Date.now();
  const currentTimestamp = Timestamp.fromMillis(nowMillis);
  const pendingExpiresAtTimestamp = Timestamp.fromMillis(nowMillis + pendingBookingExpiryMinutes * 60 * 1000);

  // Check idempotency pre-check
  const existingQuery = await db.collection('bookings')
    .where('userId', '==', customerUid)
    .where('idempotencyKey', '==', idempotencyKey)
    .limit(1)
    .get();

  if (!existingQuery.empty) {
    const existingDoc = existingQuery.docs[0];
    const data = existingDoc.data();
    return {
      isDuplicate: true,
      booking: {
        id: data.reference,
        reference: data.reference,
        status: data.status
      }
    };
  }

  if (seats.length > maxPassengers) {
    throw new FirestoreError(400, `A booking can include at most ${maxPassengers} passenger${maxPassengers === 1 ? '' : 's'}.`);
  }

  // Validate passenger uniqueness within this booking
  const seenPassengerHashes = new Set();
  const passengerHashList = [];
  for (const p of passengers) {
    const hash = getPassengerDeterministicId(p);
    if (!hash) {
      throw new FirestoreError(400, 'Each passenger must provide a valid email or phone number.');
    }
    if (seenPassengerHashes.has(hash)) {
      throw new FirestoreError(400, `Duplicate passenger ${p.fullName || p.name || p.email || p.phone} detected within the same booking.`);
    }
    seenPassengerHashes.add(hash);
    passengerHashList.push(hash);
  }

  const generatedReference = bookingReference();
  const bookingRef = db.collection('bookings').doc(generatedReference);
  const userTripLockRef = db.collection('userTripLocks').doc(`${tripId}_${customerUid}`);

  await db.runTransaction(async (transaction) => {
    const alreadyReadDocs = new Map();
    const expiredCleanupsByRef = new Map();

    const queueExpiredBookingCleanup = async (bookingRefToCheck) => {
      if (!bookingRefToCheck) return false;
      if (expiredCleanupsByRef.has(bookingRefToCheck.id)) return true;
      let bSnap = alreadyReadDocs.get(bookingRefToCheck.path);
      if (!bSnap) {
        bSnap = await transaction.get(bookingRefToCheck);
        alreadyReadDocs.set(bookingRefToCheck.path, bSnap);
      }
      if (bSnap.exists && isBookingEligibleForPendingExpiry(bSnap.data(), nowMillis)) {
        const plan = await collectExpiredBookingCleanupInTransaction(db, transaction, bSnap, alreadyReadDocs);
        expiredCleanupsByRef.set(bSnap.id, plan);
        return true;
      }
      return false;
    };

    // 1. Check each seat reservation, lock and availability
    for (const seatNum of seats) {
      const lockDocId = `${tripId}_${seatNum}`;
      const reservationRef = db.collection('seatReservations').doc(lockDocId);
      const lockRef = db.collection('seatLocks').doc(lockDocId);
      const seatRef = db.collection('trips').doc(tripId).collection('seats').doc(String(seatNum));

      const [reservationSnap, lockSnap, seatSnap] = await Promise.all([
        transaction.get(reservationRef),
        transaction.get(lockRef),
        transaction.get(seatRef)
      ]);
      alreadyReadDocs.set(reservationRef.path, reservationSnap);

      if (reservationSnap.exists) {
        const resData = reservationSnap.data() || {};
        const expRef = resData.bookingReference ? db.collection('bookings').doc(resData.bookingReference) : null;
        const expired = await queueExpiredBookingCleanup(expRef);
        if (!expired) {
          throw new FirestoreError(409, `Seat ${seatNum} is no longer available.`);
        }
      }

      if (seatSnap.exists && seatSnap.data().enabled === false) {
        throw new FirestoreError(409, `Seat ${seatNum} is unavailable.`);
      }

      if (!lockSnap.exists) {
        throw new FirestoreError(409, `Seat ${seatNum} hold expired. Please choose your seats again.`);
      }

      const lockData = lockSnap.data();
      const lockExpMillis = lockData.expiresAt ? (lockData.expiresAt.toMillis ? lockData.expiresAt.toMillis() : new Date(lockData.expiresAt).getTime()) : 0;
      if (lockExpMillis <= nowMillis || lockData.userId !== customerUid) {
        throw new FirestoreError(409, `Seat ${seatNum} hold expired. Please choose your seats again.`);
      }
    }

    // 2. Concurrency-safe passenger reservation checks via tripPassengerReservations
    for (let i = 0; i < passengers.length; i++) {
      const p = passengers[i];
      const pHash = passengerHashList[i];
      const passResRef = db.collection('tripPassengerReservations').doc(`${tripId}_${pHash}`);
      const passResSnap = alreadyReadDocs.get(passResRef.path) || await transaction.get(passResRef);
      alreadyReadDocs.set(passResRef.path, passResSnap);
      if (passResSnap.exists && passResSnap.data().status === 'ACTIVE') {
        const expRef = passResSnap.data()?.bookingReference
          ? db.collection('bookings').doc(passResSnap.data().bookingReference)
          : null;
        const expired = await queueExpiredBookingCleanup(expRef);
        if (!expired) {
          throw new FirestoreError(409, `Passenger ${p.fullName || p.name || p.email} already has an active booking for this trip.`);
        }
      }
    }

    // 3. Fallback active bookings query check
    const passengerEmails = passengers.map((p) => (p.email ? p.email.toLowerCase() : '')).filter(Boolean);
    if (passengerEmails.length > 0) {
      const activeBookingsQuery = db.collection('bookings')
        .where('tripId', '==', tripId)
        .where('status', 'in', [BookingStatusEnum.PENDING, BookingStatusEnum.UNDER_REVIEW, BookingStatusEnum.CONFIRMED]);
      const activeBookingsSnap = await transaction.get(activeBookingsQuery);

      for (const doc of activeBookingsSnap.docs) {
        alreadyReadDocs.set(doc.ref.path, doc);
        const bData = doc.data();
        if (isBookingEligibleForPendingExpiry(bData, nowMillis)) {
          await queueExpiredBookingCleanup(doc.ref);
          continue;
        }
        if (Array.isArray(bData.passengers)) {
          for (const p of bData.passengers) {
            if (p.email && passengerEmails.includes(p.email.toLowerCase())) {
              throw new FirestoreError(409, `Passenger ${p.fullName || p.name || p.email} already has an active booking for this trip.`);
            }
          }
        }
      }
    }

    // 4. Read userTripLockRef
    const userTripLockSnap = await transaction.get(userTripLockRef);

    // 5. All reads complete -> execute atomic expiry cleanups first, skipping docs overwritten below
    const skipDocPaths = new Set();
    for (const seatNum of seats) {
      skipDocPaths.add(db.collection('seatReservations').doc(`${tripId}_${seatNum}`).path);
    }
    for (const pHash of passengerHashList) {
      skipDocPaths.add(db.collection('tripPassengerReservations').doc(`${tripId}_${pHash}`).path);
    }
    for (const plan of expiredCleanupsByRef.values()) {
      applyExpiredBookingCleanupInTransaction(transaction, plan, nowMillis, skipDocPaths);
    }

    // 6. Create the booking document
    const bookingData = {
      id: generatedReference,
      reference: generatedReference,
      userId: customerUid,
      tripId,
      idempotencyKey,
      status: BookingStatusEnum.PENDING,
      pendingExpiresAt: pendingExpiresAtTimestamp,
      seats,
      passengers: passengers.map((p) => ({
        seatNumber: p.seatNumber,
        name: p.fullName || p.name || 'Passenger',
        fullName: p.fullName || p.name || 'Passenger',
        email: p.email ? p.email.toLowerCase() : '',
        phone: p.phone || '',
        address: p.address || '',
        emergencyName: p.emergencyName || '',
        emergencyPhone: p.emergencyPhone || '',
        ...(p.aadhaarEncrypted ? { aadhaarEncrypted: p.aadhaarEncrypted } : {})
      })),
      customerName: customerName || '',
      customerEmail: customerEmail || '',
      customerPhone: customerPhone || '',
      whatsappConsentAt: whatsappConsent ? currentTimestamp : null,
      payment: {
        status: PaymentStatusEnum.PENDING,
        verifiedAt: null,
        verifiedBy: null,
        instructionsAt: null,
        reportedAt: null,
        refundedAt: null
      },
      ticket: {
        id: null,
        issuedAt: null,
        revokedAt: null
      },
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    };

    transaction.set(bookingRef, bookingData);

    // 7. Create seat reservations & delete seat locks
    for (const seatNum of seats) {
      const lockDocId = `${tripId}_${seatNum}`;
      const reservationRef = db.collection('seatReservations').doc(lockDocId);
      const lockRef = db.collection('seatLocks').doc(lockDocId);

      transaction.set(reservationRef, {
        tripId,
        seatNumber: seatNum,
        bookingReference: generatedReference,
        userId: customerUid,
        pendingExpiresAt: pendingExpiresAtTimestamp,
        createdAt: FieldValue.serverTimestamp()
      });

      transaction.delete(lockRef);
    }

    // 7. Create deterministic tripPassengerReservations records
    for (let i = 0; i < passengers.length; i++) {
      const pHash = passengerHashList[i];
      const passResRef = db.collection('tripPassengerReservations').doc(`${tripId}_${pHash}`);
      transaction.set(passResRef, {
        tripId,
        passengerHash: pHash,
        bookingReference: generatedReference,
        status: 'ACTIVE',
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    }

    // 8. Update userTripLocks registry by removing booked seats
    if (userTripLockSnap.exists) {
      const locks = { ...(userTripLockSnap.data()?.locks || {}) };
      for (const seatNum of seats) {
        delete locks[String(seatNum)];
      }
      transaction.set(userTripLockRef, {
        tripId,
        userId: customerUid,
        locks,
        updatedAt: FieldValue.serverTimestamp()
      });
    }
  });

  return {
    isDuplicate: false,
    booking: {
      id: generatedReference,
      reference: generatedReference,
      status: BookingStatusEnum.PENDING
    }
  };
}

// -------------------------------------------------------------
// Customer Booking Queries
// -------------------------------------------------------------

export async function getCustomerBookingsFirestore(customerUid) {
  const db = getDb();
  const [userSnap, customerSnap] = await Promise.all([
    db.collection('bookings').where('userId', '==', customerUid).get(),
    db.collection('bookings').where('customerId', '==', customerUid).get()
  ]);

  const seenRefs = new Set();
  const bookings = [];

  const processDoc = (doc) => {
    const b = doc.data();
    const ref = b.reference || doc.id;
    if (seenRefs.has(ref)) return;
    seenRefs.add(ref);

    const createdAtDate = normalizeDate(b.createdAt) || new Date();
    const ticketAvailable = b.status === BookingStatusEnum.CONFIRMED &&
      b.payment?.status === PaymentStatusEnum.VERIFIED &&
      Boolean(b.ticket?.id && !b.ticket?.revokedAt);

    bookings.push({
      id: ref,
      reference: ref,
      status: b.status,
      createdAt: createdAtDate,
      ticketAvailable,
      seats: Array.isArray(b.seats) ? [...b.seats].sort((a, b) => a - b) : []
    });
  };

  userSnap.forEach(processDoc);
  customerSnap.forEach(processDoc);

  // Sort newest first
  bookings.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return bookings;
}

export async function getBookingByReferenceFirestore(reference, customerUid, isAdmin = false) {
  const db = getDb();
  const docRef = db.collection('bookings').doc(reference);
  const docSnap = await docRef.get();

  if (!docSnap.exists) {
    throw new FirestoreError(404, 'Booking was not found.');
  }

  const b = docSnap.data();
  const belongsToCustomer = b.userId === customerUid || b.customerId === customerUid;
  if (!belongsToCustomer && !isAdmin) {
    throw new FirestoreError(404, 'Booking was not found.');
  }

  const createdAtDate = normalizeDate(b.createdAt) || new Date();
  const ticketAvailable = b.status === BookingStatusEnum.CONFIRMED &&
    b.payment?.status === PaymentStatusEnum.VERIFIED &&
    Boolean(b.ticket?.id && !b.ticket?.revokedAt);

  return {
    id: b.reference,
    reference: b.reference,
    status: b.status,
    createdAt: createdAtDate,
    ticketAvailable,
    seats: Array.isArray(b.seats) ? [...b.seats].sort((a, b) => a - b) : [],
    passengers: b.passengers || [],
    payment: b.payment || {},
    ticket: b.ticket || {},
    customerName: b.customerName || '',
    customerPhone: b.customerPhone || '',
    whatsappConsentAt: normalizeDate(b.whatsappConsentAt)
  };
}

export async function cancelBookingCustomerFirestore(reference, customerUid, allowCancellation = true) {
  guardTestWrites('Booking cancellation');
  const db = getDb();
  if (!allowCancellation) {
    throw new FirestoreError(403, 'Cancellation requests are currently unavailable.');
  }

  const docRef = db.collection('bookings').doc(reference);
  let updatedBooking = null;

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(docRef);
    if (!snap.exists) {
      throw new FirestoreError(404, 'Booking was not found.');
    }

    const b = snap.data();
    if (b.userId !== customerUid) {
      throw new FirestoreError(404, 'Booking was not found.');
    }

    if (!['PENDING', 'UNDER_REVIEW', 'CONFIRMED'].includes(b.status)) {
      throw new FirestoreError(409, 'This booking can no longer be cancelled.');
    }

    transaction.update(docRef, {
      status: BookingStatusEnum.CANCELLATION_REQUESTED,
      updatedAt: FieldValue.serverTimestamp()
    });

    updatedBooking = {
      reference: b.reference,
      status: BookingStatusEnum.CANCELLATION_REQUESTED
    };
  });

  return updatedBooking;
}

// -------------------------------------------------------------
// Administrator Operations on Firestore Customer Data
// -------------------------------------------------------------

export async function getAdminDashboardMetricsFirestore(tripId) {
  const db = getDb();
  const targetTripId = tripId || CANONICAL_TRIP_ID;

  const activeResMap = await getActiveSeatReservationsFirestore(targetTripId).catch(() => new Map());

  const locksQuery = targetTripId
    ? db.collection('seatLocks').where('tripId', '==', targetTripId)
    : db.collection('seatLocks');

  const seatsQuery = targetTripId
    ? db.collection('trips').doc(targetTripId).collection('seats').where('enabled', '==', false)
    : null;

  const [bookingsSnap, locksSnap, seatsSnap] = await Promise.all([
    db.collection('bookings').select('tripId', 'status', 'payment.status').get().catch(() => db.collection('bookings').get()),
    locksQuery.get(),
    seatsQuery ? seatsQuery.get().catch(() => null) : null
  ]);

  let totalBookings = 0;
  let pendingBookings = 0;
  let confirmedBookings = 0;
  let cancelledBookings = 0;
  const paymentCounts = {};

  bookingsSnap.forEach((doc) => {
    const b = doc.data();
    if (targetTripId && b.tripId && b.tripId !== targetTripId) return;

    totalBookings++;
    if ([BookingStatusEnum.PENDING, BookingStatusEnum.UNDER_REVIEW, BookingStatusEnum.CANCELLATION_REQUESTED].includes(b.status)) {
      pendingBookings++;
    } else if (b.status === BookingStatusEnum.CONFIRMED) {
      confirmedBookings++;
    } else if (b.status === BookingStatusEnum.CANCELLED) {
      cancelledBookings++;
    }

    const payStatus = b.payment?.status || 'PENDING';
    paymentCounts[payStatus] = (paymentCounts[payStatus] || 0) + 1;
  });

  const allocatedSeats = activeResMap.size;

  let lockedSeats = 0;
  const nowMillis = Date.now();
  locksSnap.forEach((doc) => {
    const data = doc.data();
    const exp = data.expiresAt ? (data.expiresAt.toMillis ? data.expiresAt.toMillis() : new Date(data.expiresAt).getTime()) : 0;
    if (exp > nowMillis) lockedSeats++;
  });

  const unavailableSeats = seatsSnap ? seatsSnap.size : 0;
  const availableSeats = Math.max(0, 21 - allocatedSeats - lockedSeats - unavailableSeats);

  return {
    totalBookings,
    pendingBookings,
    confirmedBookings,
    cancelledBookings,
    allocatedSeats,
    lockedSeats,
    availableSeats,
    unavailableSeats,
    paymentSummary: paymentCounts
  };
}

export async function getAdminReportsFirestore(tripId = CANONICAL_TRIP_ID) {
  const db = getDb();
  const targetTripId = tripId || CANONICAL_TRIP_ID;

  const reservationsQuery = targetTripId
    ? db.collection('seatReservations').where('tripId', '==', targetTripId)
    : db.collection('seatReservations');

  const [bookingsSnap, reservationsSnap] = await Promise.all([
    db.collection('bookings').get(),
    reservationsQuery.get()
  ]);

  const bookingStatusCounts = {};
  const paymentStatusCounts = {};
  let passengerTotal = 0;

  bookingsSnap.forEach((doc) => {
    const b = doc.data();
    if (targetTripId && b.tripId && b.tripId !== targetTripId) return;

    const bStatus = b.status || 'PENDING';
    bookingStatusCounts[bStatus] = (bookingStatusCounts[bStatus] || 0) + 1;

    const pStatus = b.payment?.status || 'PENDING';
    paymentStatusCounts[pStatus] = (paymentStatusCounts[pStatus] || 0) + 1;

    if (Array.isArray(b.passengers)) {
      passengerTotal += b.passengers.length;
    }
  });

  const seatTotal = reservationsSnap.size;

  const bookingStatuses = Object.entries(bookingStatusCounts).map(([status, count]) => ({
    status,
    _count: { _all: count }
  }));

  const paymentStatuses = Object.entries(paymentStatusCounts).map(([status, count]) => ({
    status,
    _count: { _all: count }
  }));

  return {
    bookingStatuses,
    paymentStatuses,
    seatTotal,
    passengerTotal,
    reports: [
      {
        name: 'Booking status summary',
        description: bookingStatuses.map((item) => `${item.status}: ${item._count._all}`).join(', ')
      },
      {
        name: 'Manual payment status summary',
        description: paymentStatuses.map((item) => `${item.status}: ${item._count._all}`).join(', ')
      },
      { name: 'Seat allocations', description: String(seatTotal) },
      { name: 'Passenger records', description: String(passengerTotal) }
    ]
  };
}

export async function getAdminBookingsFirestore({ tripId, page = 1, pageSize = 50, buildWhatsAppLinkFn = null, adminPhone = '' }) {
  const db = getDb();
  const bookingsSnap = await db.collection('bookings').get();

  let allBookings = [];
  bookingsSnap.forEach((doc) => {
    const b = doc.data();
    if (tripId && b.tripId && b.tripId !== tripId) return;

    const createdAtDate = normalizeDate(b.createdAt) || new Date();
    const sortedSeats = Array.isArray(b.seats) ? [...b.seats].sort((a, b) => a - b) : [];
    const passengerCount = Array.isArray(b.passengers) ? b.passengers.length : sortedSeats.length;

    let whatsAppUrl = null;
    if (buildWhatsAppLinkFn && adminPhone) {
      const msg = [
        'MK JOURNEYS booking request',
        `Reference: ${b.reference}`,
        `Customer: ${b.customerName}`,
        `Phone: ${b.customerPhone}`,
        `Seats: ${sortedSeats.join(', ')}`,
        `Passenger count: ${passengerCount}`,
        `Status: ${b.status}`
      ].join('\n');
      whatsAppUrl = buildWhatsAppLinkFn(adminPhone, msg);
    }

    allBookings.push({
      id: b.reference,
      reference: b.reference,
      customerName: b.customerName || 'Customer',
      customerPhone: b.customerPhone || '',
      seats: sortedSeats,
      passengerCount,
      status: b.status,
      paymentStatus: b.payment?.status || PaymentStatusEnum.PENDING,
      createdAt: createdAtDate,
      whatsAppUrl
    });
  });

  allBookings.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const total = allBookings.length;
  const paginated = allBookings.slice((page - 1) * pageSize, page * pageSize);

  return { bookings: paginated, page, pageSize, total };
}

export async function updateAdminBookingStatusFirestore({ reference, status, adminId: _adminId, dbOverride = null }) {
  if (!dbOverride) guardTestWrites('Admin booking status update');
  const db = dbOverride || getDb();
  const docRef = db.collection('bookings').doc(reference);

  let updated = null;
  let issuedTicket = null;

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(docRef);
    if (!snap.exists) {
      throw new FirestoreError(404, 'Booking was not found.');
    }

    const b = snap.data();
    if (b.status !== status && !bookingTransitions[b.status]?.includes(status)) {
      throw new FirestoreError(409, `Cannot change booking status from ${b.status} to ${status}.`);
    }

    const updates = {
      status,
      updatedAt: FieldValue.serverTimestamp()
    };
    if (status !== BookingStatusEnum.PENDING) {
      updates.pendingExpiresAt = null;
    }

    if (status === BookingStatusEnum.CONFIRMED) {
      if (b.payment?.status === PaymentStatusEnum.VERIFIED) {
        if (!b.ticket?.id || b.ticket?.revokedAt) {
          const ticketId = newOpaqueToken();
          const issuedAt = Timestamp.now();
          updates.ticket = {
            id: ticketId,
            issuedAt,
            revokedAt: null
          };
          issuedTicket = { id: ticketId, issuedAt: issuedAt.toDate() };

          // Create ticketToken record for public verification
          const tokenHash = hashToken(ticketId);
          transaction.set(db.collection('ticketTokens').doc(tokenHash), {
            ticketId,
            bookingReference: reference,
            createdAt: FieldValue.serverTimestamp()
          });
        }
      }
    } else if (
      status === BookingStatusEnum.REJECTED ||
      status === BookingStatusEnum.CANCELLED ||
      status === BookingStatusEnum.REFUND_PENDING ||
      status === BookingStatusEnum.REFUNDED
    ) {
      if (b.ticket?.id) {
        updates['ticket.revokedAt'] = Timestamp.now();
      }
      // Delete seat reservations
      if (Array.isArray(b.seats) && b.tripId) {
        for (const seatNum of b.seats) {
          const resRef = db.collection('seatReservations').doc(`${b.tripId}_${seatNum}`);
          transaction.delete(resRef);
        }
      }
      // Release passenger reservations
      if (Array.isArray(b.passengers) && b.tripId) {
        for (const p of b.passengers) {
          const pHash = getPassengerDeterministicId(p);
          if (pHash) {
            const passResRef = db.collection('tripPassengerReservations').doc(`${b.tripId}_${pHash}`);
            transaction.set(passResRef, {
              status: 'RELEASED',
              releasedAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp()
            }, { merge: true });
          }
        }
      }
    }

    transaction.update(docRef, updates);
    updated = { id: reference, reference, status, prevBooking: b };
  });

  const finalSnap = await docRef.get();
  const finalData = finalSnap.data();
  const ticketAvailable = status === BookingStatusEnum.CONFIRMED &&
    finalData.payment?.status === PaymentStatusEnum.VERIFIED &&
    Boolean(finalData.ticket?.id && !finalData.ticket?.revokedAt);

  return {
    booking: { id: reference, reference, status },
    ticketAvailable,
    issuedTicket,
    prevBooking: updated.prevBooking
  };
}

export async function updateAdminPaymentStatusFirestore({ reference, status, adminId: _adminId, adminName, dbOverride = null }) {
  if (!dbOverride) guardTestWrites('Admin payment status update');
  const db = dbOverride || getDb();
  const docRef = db.collection('bookings').doc(reference);

  let updated = null;
  let issuedTicket = null;

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(docRef);
    if (!snap.exists) {
      throw new FirestoreError(404, 'Booking was not found.');
    }

    const b = snap.data();
    if (
      [BookingStatusEnum.CANCELLED, BookingStatusEnum.REJECTED].includes(b.status) &&
      [PaymentStatusEnum.INSTRUCTIONS_SENT, PaymentStatusEnum.REPORTED, PaymentStatusEnum.VERIFIED].includes(status)
    ) {
      throw new FirestoreError(409, `Cannot update payment status for a booking that is already ${b.status}.`);
    }

    const currentStatus = b.payment?.status || PaymentStatusEnum.PENDING;

    if (currentStatus !== status && !paymentTransitions[currentStatus]?.includes(status)) {
      throw new FirestoreError(409, `Cannot change payment status from ${currentStatus} to ${status}.`);
    }

    const nowTimestamp = Timestamp.now();
    const paymentUpdates = {
      ...b.payment,
      status,
      ...(status === PaymentStatusEnum.INSTRUCTIONS_SENT ? { instructionsAt: nowTimestamp } : {}),
      ...(status === PaymentStatusEnum.REPORTED ? { reportedAt: nowTimestamp } : {}),
      ...(status === PaymentStatusEnum.VERIFIED ? { verifiedAt: nowTimestamp, verifiedBy: adminName } : {}),
      ...(status === PaymentStatusEnum.REFUNDED ? { refundedAt: nowTimestamp } : {})
    };

    const updates = {
      payment: paymentUpdates,
      updatedAt: FieldValue.serverTimestamp()
    };
    if (status !== PaymentStatusEnum.PENDING) {
      updates.pendingExpiresAt = null;
    }

    if (status === PaymentStatusEnum.VERIFIED && b.status === BookingStatusEnum.CONFIRMED) {
      if (!b.ticket?.id || b.ticket?.revokedAt) {
        const ticketId = newOpaqueToken();
        const issuedAt = Timestamp.now();
        updates.ticket = {
          id: ticketId,
          issuedAt,
          revokedAt: null
        };
        issuedTicket = { id: ticketId, issuedAt: issuedAt.toDate() };

        const tokenHash = hashToken(ticketId);
        transaction.set(db.collection('ticketTokens').doc(tokenHash), {
          ticketId,
          bookingReference: reference,
          createdAt: FieldValue.serverTimestamp()
        });
      }
    } else if (status === PaymentStatusEnum.REFUND_PENDING || status === PaymentStatusEnum.REFUNDED) {
      if (b.ticket?.id) {
        updates['ticket.revokedAt'] = nowTimestamp;
      }
    }

    transaction.update(docRef, updates);
    updated = {
      bookingReference: reference,
      status,
      verifiedAt: status === PaymentStatusEnum.VERIFIED ? nowTimestamp.toDate() : (normalizeDate(b.payment?.verifiedAt) || null),
      verifiedBy: status === PaymentStatusEnum.VERIFIED ? adminName : (b.payment?.verifiedBy || null),
      allowedTransitions: paymentTransitions[status],
      prevBooking: b
    };
  });

  return { payment: updated, issuedTicket };
}

export async function getAdminPaymentsFirestore({ page = 1, pageSize = 50 }) {
  const db = getDb();
  const bookingsSnap = await db.collection('bookings').get();

  const payments = [];
  bookingsSnap.forEach((doc) => {
    const b = doc.data();
    const pay = b.payment || { status: PaymentStatusEnum.PENDING };
    payments.push({
      bookingReference: b.reference,
      status: pay.status,
      verifiedAt: normalizeDate(pay.verifiedAt),
      verifiedBy: pay.verifiedBy || null,
      allowedTransitions: paymentTransitions[pay.status] || [],
      createdAt: normalizeDate(b.createdAt) || new Date()
    });
  });

  payments.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const total = payments.length;
  const paginated = payments.slice((page - 1) * pageSize, page * pageSize);

  return { payments: paginated, page, pageSize, total };
}

export async function getAdminPassengersFirestore({ page = 1, pageSize = 50, q = '' }) {
  const db = getDb();
  const bookingsSnap = await db.collection('bookings').get();

  const passengers = [];
  const query = q.trim().toLowerCase();

  bookingsSnap.forEach((doc) => {
    const b = doc.data();
    const bCreatedAt = normalizeDate(b.createdAt) || new Date();
    if (Array.isArray(b.passengers)) {
      b.passengers.forEach((p, idx) => {
        const name = p.fullName || p.name || '';
        const email = p.email || '';
        const phone = p.phone || '';
        const ref = b.reference || '';

        if (!query || name.toLowerCase().includes(query) || email.toLowerCase().includes(query) || phone.includes(query) || ref.toLowerCase().includes(query)) {
          passengers.push({
            id: `${b.reference}_${idx}`,
            name,
            email,
            phone,
            bookingReference: ref,
            bookingStatus: b.status,
            seatNumber: p.seatNumber,
            createdAt: bCreatedAt
          });
        }
      });
    }
  });

  passengers.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const total = passengers.length;
  const paginated = passengers.slice((page - 1) * pageSize, page * pageSize);

  return { passengers: paginated, page, pageSize, total };
}

export async function verifyTicketTokenFirestore(token) {
  const db = getDb();
  const tokenHash = hashToken(token);
  const tokenDoc = await db.collection('ticketTokens').doc(tokenHash).get();

  let bookingReference = null;
  let ticketId = null;
  let expired = false;

  if (tokenDoc.exists) {
    const data = tokenDoc.data();
    bookingReference = data.bookingReference;
    ticketId = data.ticketId;
    if (data.expiresAt) {
      const expDate = data.expiresAt.toDate ? data.expiresAt.toDate() : new Date(data.expiresAt);
      if (expDate <= new Date()) {
        expired = true;
      }
    }
  } else {
    // Also try checking bookings where ticket.id === token
    const query = await db.collection('bookings').where('ticket.id', '==', token).limit(1).get();
    if (!query.empty) {
      bookingReference = query.docs[0].id;
      ticketId = query.docs[0].data().ticket?.id;
    }
  }

  if (!bookingReference) {
    return null;
  }

  const bookingDoc = await db.collection('bookings').doc(bookingReference).get();
  if (!bookingDoc.exists) return null;

  const b = bookingDoc.data();
  return {
    booking: b,
    ticketId: ticketId || b.ticket?.id,
    expired
  };
}

// -------------------------------------------------------------
// Trips, Seats & Settings Firestore Foundation Services
// -------------------------------------------------------------

export async function getTripFirestore(tripId = CANONICAL_TRIP_ID) {
  const db = getDb();
  const docSnap = await db.collection('trips').doc(tripId).get();
  if (!docSnap.exists) {
    throw new FirestoreError(404, 'Trip was not found.');
  }
  const data = docSnap.data();
  return {
    id: tripId,
    name: data.name || 'MK JOURNEYS Strangers Trip',
    capacity: data.capacity || 21,
    bookingOpen: Boolean(data.bookingOpen),
    announcement: data.announcement || '',
    tripDate: normalizeDate(data.tripDate),
    createdAt: normalizeDate(data.createdAt),
    updatedAt: normalizeDate(data.updatedAt)
  };
}

export async function getActiveTripFirestore() {
  const db = getDb();
  const snap = await db.collection('trips')
    .where('bookingOpen', '==', true)
    .limit(1)
    .get();

  if (snap.empty) {
    const canonical = await db.collection('trips').doc(CANONICAL_TRIP_ID).get();
    if (canonical.exists && canonical.data().bookingOpen) {
      const data = canonical.data();
      return {
        id: CANONICAL_TRIP_ID,
        name: data.name || 'MK JOURNEYS Strangers Trip',
        capacity: data.capacity || 21,
        bookingOpen: true,
        announcement: data.announcement || '',
        tripDate: normalizeDate(data.tripDate),
        createdAt: normalizeDate(data.createdAt),
        updatedAt: normalizeDate(data.updatedAt)
      };
    }
    throw new FirestoreError(503, 'Booking is currently unavailable.');
  }

  const doc = snap.docs[0];
  const data = doc.data();
  return {
    id: doc.id,
    name: data.name || 'MK JOURNEYS Strangers Trip',
    capacity: data.capacity || 21,
    bookingOpen: true,
    announcement: data.announcement || '',
    tripDate: normalizeDate(data.tripDate),
    createdAt: normalizeDate(data.createdAt),
    updatedAt: normalizeDate(data.updatedAt)
  };
}

export async function getSeatsFirestore(tripId = CANONICAL_TRIP_ID) {
  const db = getDb();
  const [seatsSnap, locksMap, resMap] = await Promise.all([
    db.collection('trips').doc(tripId).collection('seats').orderBy('number', 'asc').get(),
    getActiveSeatLocksFirestore(tripId).catch(() => new Map()),
    getActiveSeatReservationsFirestore(tripId).catch(() => new Map())
  ]);

  let seatsData = [];
  if (!seatsSnap.empty) {
    seatsSnap.forEach((doc) => {
      const s = doc.data();
      const num = Number(s.number);
      const enabled = s.enabled !== false;
      const isReserved = resMap.has(num);
      const activeLock = locksMap.get(num);

      let status = 'available';
      let lockedUntil = undefined;
      if (!enabled) {
        status = 'unavailable';
      } else if (isReserved) {
        status = 'booked';
      } else if (activeLock) {
        status = 'locked';
        lockedUntil = activeLock.expiresAt.getTime();
      }

      seatsData.push({
        id: num,
        number: num,
        row: s.row || (num >= 17 ? 5 : Math.ceil(num / 4)),
        side: s.side || (num >= 17 ? (num < 19 ? 'left' : num === 19 ? 'center' : 'right') : ((num - 1) % 4 < 2 ? 'left' : 'right')),
        type: s.type || (num >= 17 ? (num === 19 ? 'center' : 'rear') : (((num - 1) % 4 === 0 || (num - 1) % 4 === 3) ? 'window' : 'aisle')),
        enabled,
        status,
        ...(lockedUntil ? { lockedUntil } : {})
      });
    });
  } else {
    // If subcollection not yet populated, render from SEAT_LAYOUT definitions
    seatsData = SEAT_LAYOUT.map((def) => {
      const num = def.number;
      const isReserved = resMap.has(num);
      const activeLock = locksMap.get(num);
      let status = 'available';
      let lockedUntil = undefined;
      if (isReserved) {
        status = 'booked';
      } else if (activeLock) {
        status = 'locked';
        lockedUntil = activeLock.expiresAt.getTime();
      }
      return {
        id: num,
        number: num,
        row: def.row,
        side: def.side,
        type: def.type,
        enabled: true,
        status,
        ...(lockedUntil ? { lockedUntil } : {})
      };
    });
  }

  return seatsData.sort((a, b) => a.number - b.number);
}

export async function updateSeatEnabledFirestore(tripId = CANONICAL_TRIP_ID, seatNumber, enabled) {
  guardTestWrites('Seat enabled status update');
  const db = getDb();
  const num = Number(seatNumber);
  if (!Number.isInteger(num) || num < 1 || num > 21) {
    throw new FirestoreError(400, 'Invalid seat number.');
  }

  const seatRef = db.collection('trips').doc(tripId).collection('seats').doc(String(num));
  const resRef = db.collection('seatReservations').doc(`${tripId}_${num}`);
  const lockRef = db.collection('seatLocks').doc(`${tripId}_${num}`);

  await db.runTransaction(async (transaction) => {
    const seatSnap = await transaction.get(seatRef);

    if (!enabled) {
      const [resSnap, lockSnap] = await Promise.all([
        transaction.get(resRef),
        transaction.get(lockRef)
      ]);
      if (resSnap.exists) {
        throw new FirestoreError(409, 'A seat with a booking request cannot be disabled.');
      }
      if (lockSnap.exists) {
        const lockData = lockSnap.data();
        const exp = lockData.expiresAt?.toMillis ? lockData.expiresAt.toMillis() : new Date(lockData.expiresAt).getTime();
        if (exp > Date.now()) {
          throw new FirestoreError(409, 'A temporarily held seat cannot be disabled.');
        }
      }
    }

    if (!seatSnap.exists) {
      const def = SEAT_LAYOUT.find((s) => s.number === num) || {
        number: num,
        row: num >= 17 ? 5 : Math.ceil(num / 4),
        side: num >= 17 ? (num < 19 ? 'left' : num === 19 ? 'center' : 'right') : ((num - 1) % 4 < 2 ? 'left' : 'right'),
        type: num >= 17 ? (num === 19 ? 'center' : 'rear') : (((num - 1) % 4 === 0 || (num - 1) % 4 === 3) ? 'window' : 'aisle')
      };
      transaction.set(seatRef, {
        ...def,
        enabled,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    } else {
      transaction.update(seatRef, {
        enabled,
        updatedAt: FieldValue.serverTimestamp()
      });
    }
  });

  return {
    number: num,
    enabled,
    status: enabled ? 'AVAILABLE' : 'UNAVAILABLE'
  };
}

export async function getAdminSettingsFirestore(docPath = 'settings/admin') {
  const db = getDb();
  const snap = await db.doc(docPath).get();
  if (snap.exists) {
    const raw = snap.data();
    const { createdAt, updatedAt, createdByUid, updatedByUid, ...cleanData } = raw;
    const merged = { ...defaultAdminSettings, ...cleanData };
    const parsed = adminSettingsSchema.safeParse(merged);
    if (parsed.success) return parsed.data;
  }
  return { ...defaultAdminSettings };
}

export async function updateAdminSettingsFirestore(updates, docPath = 'settings/admin') {
  guardTestWrites('Admin settings update');
  const db = getDb();
  const settingsRef = db.doc(docPath);
  let savedSettings = null;

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(settingsRef);
    const raw = snap.exists ? snap.data() : { ...defaultAdminSettings };
    const { createdAt, updatedAt, createdByUid, updatedByUid, ...cleanCurrent } = raw;
    const merged = { ...cleanCurrent, ...updates };
    const validated = adminSettingsSchema.parse(merged);

    transaction.set(settingsRef, {
      ...validated,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });

    savedSettings = validated;
  });

  return savedSettings;
}

export async function getAdminSeatsFirestore(tripId = CANONICAL_TRIP_ID) {
  const db = getDb();
  const [seatsSnap, locksMap, resMap] = await Promise.all([
    db.collection('trips').doc(tripId).collection('seats').orderBy('number', 'asc').get().catch(() => ({ docs: [] })),
    getActiveSeatLocksFirestore(tripId).catch(() => new Map()),
    getActiveSeatReservationsFirestore(tripId).catch(() => new Map())
  ]);

  const seatsMap = new Map();
  (seatsSnap.docs || []).forEach((doc) => {
    const data = doc.data();
    seatsMap.set(Number(data.number), data);
  });

  const seats = [];
  for (let num = 1; num <= 21; num++) {
    const fsSeat = seatsMap.get(num);
    const enabled = fsSeat ? fsSeat.enabled !== false : true;
    const fsRes = resMap.get(num);
    const fsLock = locksMap.get(num);

    let status = 'AVAILABLE';
    let bookingReference = null;
    let lockExpiresAt = null;

    if (!enabled) {
      status = 'UNAVAILABLE';
    } else if (fsRes) {
      status = 'CONFIRMED';
      bookingReference = fsRes.bookingReference || null;
    } else if (fsLock) {
      status = 'LOCKED';
      lockExpiresAt = fsLock.expiresAt;
    }

    seats.push({
      number: num,
      enabled,
      status,
      bookingReference,
      lockExpiresAt
    });
  }

  return seats;
}

export async function getAdminTripsFirestore() {
  const db = getDb();
  const snap = await db.collection('trips').orderBy('createdAt', 'asc').get().catch(() => ({ docs: [] }));
  if (snap.docs && snap.docs.length > 0) {
    return snap.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        name: data.name || 'MK JOURNEYS Strangers Trip',
        bookingOpen: Boolean(data.bookingOpen),
        capacity: data.capacity || 21,
        announcement: data.announcement || '',
        tripDate: normalizeDate(data.tripDate)
      };
    });
  }

  return [{
    id: CANONICAL_TRIP_ID,
    name: 'MK JOURNEYS Strangers Trip',
    bookingOpen: true,
    capacity: 21,
    announcement: '',
    tripDate: null
  }];
}

export async function updateTripFirestore(tripId, updates) {
  guardTestWrites('Trip update');
  const db = getDb();
  const tripRef = db.collection('trips').doc(tripId);
  let updatedTrip = null;

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(tripRef);
    const current = snap.exists ? snap.data() : {
      id: tripId,
      name: 'MK JOURNEYS Strangers Trip',
      bookingOpen: true,
      capacity: 21,
      announcement: '',
      tripDate: null
    };

    const cleanUpdates = {};
    if (updates.bookingOpen !== undefined) cleanUpdates.bookingOpen = Boolean(updates.bookingOpen);
    if (updates.announcement !== undefined) cleanUpdates.announcement = updates.announcement || '';
    if (updates.tripDate !== undefined) {
      cleanUpdates.tripDate = updates.tripDate ? new Date(updates.tripDate) : null;
    }
    cleanUpdates.updatedAt = FieldValue.serverTimestamp();

    transaction.set(tripRef, { ...current, ...cleanUpdates }, { merge: true });

    updatedTrip = {
      id: tripId,
      name: current.name || 'MK JOURNEYS Strangers Trip',
      bookingOpen: cleanUpdates.bookingOpen !== undefined ? cleanUpdates.bookingOpen : Boolean(current.bookingOpen),
      capacity: current.capacity || 21,
      announcement: cleanUpdates.announcement !== undefined ? cleanUpdates.announcement : (current.announcement || ''),
      tripDate: cleanUpdates.tripDate !== undefined ? cleanUpdates.tripDate : normalizeDate(current.tripDate)
    };
  });

  return updatedTrip;
}
