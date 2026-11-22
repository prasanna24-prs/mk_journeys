import { randomUUID } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { firestore } from './firebase.js';

const SENSITIVE_KEY_REGEX = /(password|token|secret|aadhaar|credential|apiKey|authorization|cookie|session|key|private)/i;

/**
 * Strips sensitive fields, passwords, tokens, Aadhaar, secrets, and excessive bodies.
 *
 * @param {Record<string, unknown>} [metadata]
 * @returns {Record<string, unknown>}
 */
export function sanitizeLogMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return {};
  }
  const clean = {};
  for (const [key, val] of Object.entries(metadata)) {
    if (SENSITIVE_KEY_REGEX.test(key)) {
      continue;
    }
    if (val === null || val === undefined) {
      clean[key] = null;
    } else if (typeof val === 'string') {
      clean[key] = val.length > 500 ? val.slice(0, 500) + '...' : val;
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      clean[key] = val;
    } else if (val instanceof Date) {
      clean[key] = val.toISOString();
    } else if (typeof val === 'object' && !Array.isArray(val)) {
      clean[key] = sanitizeLogMetadata(val);
    }
  }
  return clean;
}

function normalizeDate(val) {
  if (!val) return null;
  if (typeof val.toDate === 'function') return val.toDate();
  if (val instanceof Date) return val;
  if (typeof val === 'string' || typeof val === 'number') {
    const d = new Date(val);
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function getDb(customDb) {
  const db = customDb || firestore;
  if (!db) {
    throw new Error('Firestore is not initialized.');
  }
  return db;
}

/**
 * Creates an append-only administrator activity log record in Cloud Firestore.
 * Concurrency-safe, non-blocking, and handles failures without rolling back main operations.
 *
 * @param {object} params
 * @param {string} params.actorId Administrator Firebase UID (required)
 * @param {string} [params.actorEmail] Administrator email where available
 * @param {string} params.action Action/event type (required, e.g. 'BOOKING_CONFIRMED')
 * @param {string} params.recordType Target entity type (required, e.g. 'Booking', 'Seat', 'Trip')
 * @param {string} params.recordId Target entity ID (required)
 * @param {Record<string, unknown>} [params.metadata] Safe descriptive metadata
 * @param {string} [params.correlationId] Request correlation ID where available
 * @param {import('firebase-admin/firestore').Firestore} [params.dbInstance]
 * @returns {Promise<{ id: string, created: boolean }>}
 */
export async function createAdminActivityLogFirestore({
  actorId,
  actorEmail = null,
  actorName = null,
  action,
  recordType,
  recordId,
  metadata = {},
  correlationId = null,
  dbInstance = null
}) {
  if (!actorId || !action || !recordType || !recordId) {
    return { id: '', created: false };
  }

  try {
    const db = getDb(dbInstance);
    const logId = randomUUID();
    const docRef = db.collection('adminActivityLogs').doc(logId);
    const sanitizedMeta = sanitizeLogMetadata(metadata);

    await docRef.set({
      id: logId,
      actorId: String(actorId),
      actorEmail: actorEmail ? String(actorEmail).trim() : null,
      actorName: actorName ? String(actorName).trim() : null,
      action: String(action).trim(),
      recordType: String(recordType).trim(),
      recordId: String(recordId).trim(),
      metadata: sanitizedMeta,
      correlationId: correlationId ? String(correlationId).trim() : null,
      timestamp: FieldValue.serverTimestamp(),
      createdAt: FieldValue.serverTimestamp()
    });

    return { id: logId, created: true };
  } catch (err) {
    console.error('Failed to write admin activity log to Firestore:', err?.message || err);
    return { id: '', created: false };
  }
}

/**
 * Queries administrator activity logs from Cloud Firestore with pagination and server-side filtering.
 *
 * @param {object} [options]
 * @param {number} [options.page=1]
 * @param {number} [options.pageSize=50]
 * @param {string} [options.action]
 * @param {string} [options.recordType]
 * @param {string} [options.actorId]
 * @param {import('firebase-admin/firestore').Firestore} [options.dbInstance]
 * @returns {Promise<{ logs: Array<object>, page: number, pageSize: number, total: number }>}
 */
export async function getAdminActivityLogsFirestore({
  page = 1,
  pageSize = 50,
  action = null,
  recordType = null,
  actorId = null,
  dbInstance = null
} = {}) {
  const db = getDb(dbInstance);
  const pageNum = Math.max(1, Number(page) || 1);
  const sizeNum = Math.min(100, Math.max(1, Number(pageSize) || 50));

  let query = db.collection('adminActivityLogs');

  if (action) {
    query = query.where('action', '==', action);
  }
  if (recordType) {
    query = query.where('recordType', '==', recordType);
  }
  if (actorId) {
    query = query.where('actorId', '==', actorId);
  }

  // Fetch documents ordered by timestamp descending
  let snap;
  try {
    snap = await query.orderBy('timestamp', 'desc').get();
  } catch {
    // Fallback if composite index is pending: fetch and sort client-side
    snap = await query.get();
  }

  const allLogs = [];
  snap.forEach((doc) => {
    const data = doc.data();
    const createdAt = normalizeDate(data.timestamp || data.createdAt) || new Date();
    allLogs.push({
      id: doc.id,
      actor: data.actorEmail || data.actorId,
      actorEmail: data.actorEmail || null,
      actorId: data.actorId,
      action: data.action,
      recordType: data.recordType,
      recordId: data.recordId,
      metadata: data.metadata || {},
      createdAt
    });
  });

  // Sort descending by creation date
  allLogs.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  const total = allLogs.length;
  const paginated = allLogs.slice((pageNum - 1) * sizeNum, pageNum * sizeNum);

  return {
    logs: paginated,
    page: pageNum,
    pageSize: sizeNum,
    total
  };
}

/**
 * Retrieves the most recent previous ticket scan log from Firestore for ticket verification continuity.
 *
 * @param {string} reference Booking reference
 * @param {import('firebase-admin/firestore').Firestore} [dbInstance]
 * @returns {Promise<{ result: string, scannedAt: Date, administrator: string } | null>}
 */
export async function getPreviousTicketScanFirestore(reference, dbInstance = null) {
  if (!reference) return null;
  const db = getDb(dbInstance);

  try {
    const snap = await db.collection('adminActivityLogs')
      .where('recordType', '==', 'TicketScan')
      .where('recordId', '==', reference)
      .orderBy('timestamp', 'desc')
      .limit(1)
      .get();

    if (!snap.empty) {
      const data = snap.docs[0].data();
      const scannedAt = normalizeDate(data.timestamp || data.createdAt) || new Date();
      let adminName = data.actorName || null;
      if (!adminName && data.actorId) {
        try {
          const adminDoc = await db.collection('admins').doc(data.actorId).get();
          if (adminDoc.exists) adminName = adminDoc.data()?.name || null;
        } catch {}
      }
      return {
        result: data.action.replace(/^TICKET_SCAN_/, ''),
        scannedAt,
        administrator: data.actorEmail || data.actorId,
        administratorName: adminName
      };
    }
  } catch {
    // If order-by fails due to missing composite index, query without order and sort client-side
    try {
      const snap = await db.collection('adminActivityLogs')
        .where('recordType', '==', 'TicketScan')
        .where('recordId', '==', reference)
        .get();

      if (!snap.empty) {
        const sorted = snap.docs.map((d) => d.data()).sort((a, b) => {
          const tA = normalizeDate(a.timestamp || a.createdAt)?.getTime() || 0;
          const tB = normalizeDate(b.timestamp || b.createdAt)?.getTime() || 0;
          return tB - tA;
        });
        const data = sorted[0];
        const scannedAt = normalizeDate(data.timestamp || data.createdAt) || new Date();
        let adminName = data.actorName || null;
        if (!adminName && data.actorId) {
          try {
            const adminDoc = await db.collection('admins').doc(data.actorId).get();
            if (adminDoc.exists) adminName = adminDoc.data()?.name || null;
          } catch {}
        }
        return {
          result: data.action.replace(/^TICKET_SCAN_/, ''),
          scannedAt,
          administrator: data.actorEmail || data.actorId,
          administratorName: adminName
        };
      }
    } catch {}
  }

  return null;
}
