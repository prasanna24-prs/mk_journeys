import { FieldValue } from 'firebase-admin/firestore';
import { firestore } from './firebase.js';
import { CANONICAL_TRIP_ID, SEAT_LAYOUT, adminSettingsSchema, defaultAdminSettings } from './settingsSchema.js';

export class BootstrapVerificationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BootstrapVerificationError';
  }
}

/**
 * Safe, idempotent Firestore initialization utility.
 * Default mode is dryRun=true (read-only audit).
 * To execute writes, dryRun=false and execute=true MUST be passed AND
 * process.env.ALLOW_FIRESTORE_BOOTSTRAP must be 'true'.
 */
export async function runFirestoreBootstrap({
  dryRun = true,
  execute = false,
  tripId = CANONICAL_TRIP_ID,
  bookingOpen = true,
  dbInstance = null,
  initialSettings = defaultAdminSettings,
  settingsDocPath = 'settings/admin'
} = {}) {
  const db = dbInstance || firestore;
  if (!db) {
    throw new Error('Firestore is not initialized.');
  }

  const report = {
    dryRun: Boolean(dryRun || !execute),
    tripId,
    settings: { exists: false, action: 'NONE' },
    trip: { exists: false, action: 'NONE' },
    seats: {
      existingCount: 0,
      missingSeats: [],
      disabledSeatsPreserved: [],
      action: 'NONE'
    },
    createdDocuments: [],
    preservedDocuments: [],
    backfilledDocuments: [],
    verified: false
  };

  // 1. Audit settings
  const settingsRef = db.doc(settingsDocPath);
  const settingsSnap = await settingsRef.get();
  report.settings.exists = settingsSnap.exists;
  let settingsNeedsBackfill = false;
  if (settingsSnap.exists) {
    const current = settingsSnap.data() || {};
    for (const k of Object.keys(defaultAdminSettings)) {
      if (current[k] === undefined) {
        settingsNeedsBackfill = true;
        break;
      }
    }
    if (settingsNeedsBackfill) {
      report.settings.action = dryRun || !execute ? 'WOULD_BACKFILL_MISSING' : 'BACKFILLED_MISSING';
      if (!dryRun && execute) report.backfilledDocuments.push(settingsDocPath);
    } else {
      report.settings.action = 'PRESERVED';
      report.preservedDocuments.push(settingsDocPath);
    }
  } else {
    report.settings.action = dryRun || !execute ? 'WOULD_CREATE' : 'CREATED';
    if (!dryRun && execute) report.createdDocuments.push(settingsDocPath);
  }

  // 2. Audit trips/{tripId}
  const tripRef = db.collection('trips').doc(tripId);
  const tripSnap = await tripRef.get();
  report.trip.exists = tripSnap.exists;
  if (tripSnap.exists) {
    report.trip.action = 'PRESERVED';
    report.preservedDocuments.push(`trips/${tripId}`);
  } else {
    report.trip.action = dryRun || !execute ? 'WOULD_CREATE' : 'CREATED';
    if (!dryRun && execute) report.createdDocuments.push(`trips/${tripId}`);
  }

  // 3. Audit trips/{tripId}/seats/1..21
  const existingSeatsSnap = await tripRef.collection('seats').get();
  const existingSeatsMap = new Map();
  existingSeatsSnap.forEach((doc) => {
    const data = doc.data();
    existingSeatsMap.set(Number(data.number), data);
    report.preservedDocuments.push(`trips/${tripId}/seats/${doc.id}`);
    if (data.enabled === false) {
      report.seats.disabledSeatsPreserved.push(Number(data.number));
    }
  });
  report.seats.existingCount = existingSeatsMap.size;

  for (const def of SEAT_LAYOUT) {
    if (!existingSeatsMap.has(def.number)) {
      report.seats.missingSeats.push(def.number);
      if (!dryRun && execute) {
        report.createdDocuments.push(`trips/${tripId}/seats/${def.number}`);
      }
    }
  }

  if (report.seats.missingSeats.length > 0) {
    report.seats.action = dryRun || !execute ? 'WOULD_CREATE_MISSING' : 'CREATED_MISSING';
  } else {
    report.seats.action = 'ALL_SEATS_PRESENT';
  }

  // If dry-run or not executing, return the audit report without writing anything
  if (dryRun || !execute) {
    return report;
  }

  // Execution Guard: protect against accidental live writes
  if (process.env.ALLOW_FIRESTORE_BOOTSTRAP !== 'true') {
    throw new Error(
      'Bootstrap write aborted: process.env.ALLOW_FIRESTORE_BOOTSTRAP must be explicitly set to "true" to perform writes.'
    );
  }

  if (process.env.NODE_ENV === 'test' && !process.env.FIRESTORE_EMULATOR_HOST) {
    throw new BootstrapVerificationError(
      '[EMULATOR SAFETY GUARD] Refusing bootstrap execution: automated tests must not write to live Firebase project "mk-journeys-5cf75" without FIRESTORE_EMULATOR_HOST configured.'
    );
  }

  // --- EXECUTION PHASE (Concurrency-safe and idempotent) ---

  // A. Atomic settings initialization
  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(settingsRef);
    if (!snap.exists) {
      const validated = adminSettingsSchema.parse(initialSettings);
      transaction.set(settingsRef, {
        ...validated,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    } else {
      // Patch missing fields only without overwriting existing fields
      const current = snap.data();
      const { createdAt, updatedAt, createdByUid, updatedByUid, ...cleanCurrent } = current;
      let hasMissing = false;
      const patched = { ...cleanCurrent };
      for (const [k, v] of Object.entries(defaultAdminSettings)) {
        if (patched[k] === undefined) {
          patched[k] = v;
          hasMissing = true;
        }
      }
      if (hasMissing) {
        const validated = adminSettingsSchema.parse(patched);
        transaction.set(settingsRef, {
          ...validated,
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      }
    }
  });

  // B. Atomic trip initialization
  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(tripRef);
    if (!snap.exists) {
      transaction.set(tripRef, {
        id: tripId,
        name: 'MK JOURNEYS Strangers Trip',
        capacity: 21,
        bookingOpen: Boolean(bookingOpen),
        announcement: '',
        tripDate: null,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    }
  });

  // C. Atomic missing seats creation (preserving existing & disabled seats)
  await db.runTransaction(async (transaction) => {
    const seatRefs = SEAT_LAYOUT.map((def) => tripRef.collection('seats').doc(String(def.number)));
    const seatSnaps = await Promise.all(seatRefs.map((ref) => transaction.get(ref)));

    for (let i = 0; i < SEAT_LAYOUT.length; i++) {
      const snap = seatSnaps[i];
      const def = SEAT_LAYOUT[i];

      if (!snap.exists) {
        transaction.set(seatRefs[i], {
          number: def.number,
          enabled: true,
          row: def.row,
          side: def.side,
          type: def.type,
          x: def.x,
          y: def.y,
          updatedAt: FieldValue.serverTimestamp()
        });
      }
    }
  });

  // D. Post-Bootstrap Verification Assertion
  const finalSeatsSnap = await tripRef.collection('seats').get();
  if (finalSeatsSnap.size !== 21) {
    throw new BootstrapVerificationError(`Verification failed: Expected 21 seats, found ${finalSeatsSnap.size}.`);
  }

  const seenNumbers = new Set();
  finalSeatsSnap.forEach((doc) => {
    const data = doc.data();
    const num = Number(data.number);
    if (!Number.isInteger(num) || num < 1 || num > 21) {
      throw new BootstrapVerificationError(`Verification failed: Invalid seat number ${data.number}.`);
    }
    if (seenNumbers.has(num)) {
      throw new BootstrapVerificationError(`Verification failed: Duplicate seat number ${num}.`);
    }
    seenNumbers.add(num);
  });

  report.verified = true;
  return report;
}
