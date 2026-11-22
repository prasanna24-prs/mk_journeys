import { createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { config, hasWhatsAppConfiguration } from './config.js';
import { firestore } from './firebase.js';

export const WhatsAppNotificationStatus = Object.freeze({
  QUEUED: 'QUEUED',
  SENDING: 'SENDING',
  SENT: 'SENT',
  DELIVERED: 'DELIVERED',
  READ: 'READ',
  FAILED: 'FAILED',
  RETRY: 'RETRY'
});

export const WhatsAppRecipientType = Object.freeze({
  CUSTOMER: 'CUSTOMER',
  ADMIN: 'ADMIN'
});

export const WhatsAppNotificationEvent = Object.freeze({
  BOOKING_PENDING: 'BOOKING_PENDING',
  BOOKING_STATUS: 'BOOKING_STATUS',
  PAYMENT_STATUS: 'PAYMENT_STATUS',
  TICKET_ISSUED: 'TICKET_ISSUED'
});

export const maxAttempts = 5;
export const leaseDurationMs = 5 * 60 * 1000;

export class CloudApiError extends Error {
  constructor(message, retryable, errorCode) {
    super(message);
    this.retryable = retryable;
    this.errorCode = errorCode;
  }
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

function eventLabel(event) {
  switch (event) {
    case 'BOOKING_REQUESTED':
    case WhatsAppNotificationEvent.BOOKING_REQUESTED:
      return 'New booking request';
    case 'BOOKING_STATUS':
    case WhatsAppNotificationEvent.BOOKING_STATUS:
      return 'Booking update';
    case 'PAYMENT_STATUS':
    case WhatsAppNotificationEvent.PAYMENT_STATUS:
      return 'Payment update';
    case 'TICKET_ISSUED':
    case WhatsAppNotificationEvent.TICKET_ISSUED:
      return 'Digital ticket issued';
    default:
      return String(event || 'Notification');
  }
}

export function recordErrorCode(error) {
  return error instanceof CloudApiError ? error.errorCode : 'network_error';
}

/**
 * Enqueues a WhatsApp notification into Firestore.
 *
 * @param {object} inputOrTx
 * @param {object} [maybeInput]
 * @returns {Promise<string|null>}
 */
export async function enqueueWhatsAppNotification(inputOrTx, maybeInput) {
  const input = maybeInput || inputOrTx;
  if (!input || !input.event) return null;

  const db = firestore;
  const dedupeKey = input.dedupeKey || `dedupe:${Date.now()}:${randomUUID()}`;
  const notifId = input.id || randomUUID();

  if (db) {
    try {
      // Idempotency: verify if dedupeKey already exists
      const existingSnap = await db.collection('whatsappNotifications')
        .where('dedupeKey', '==', dedupeKey)
        .limit(1)
        .get();

      if (!existingSnap.empty) {
        return existingSnap.docs[0].id;
      }

      const docRef = db.collection('whatsappNotifications').doc(notifId);
      const rawPhone = input.phone || '';
      const phone = String(rawPhone).replace(/\D/g, '');

      await docRef.set({
        id: notifId,
        bookingReference: input.bookingReference || null,
        recipientType: input.recipientType || 'CUSTOMER',
        recipientUserId: input.recipientUserId || null,
        phone,
        event: input.event,
        eventValue: input.eventValue || null,
        dedupeKey,
        status: 'QUEUED',
        attempts: 0,
        maxAttempts,
        nextAttemptAt: FieldValue.serverTimestamp(),
        sentAt: null,
        deliveredAt: null,
        readAt: null,
        failedAt: null,
        lastErrorCode: null,
        providerMessageId: null,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
    } catch (err) {
      console.error('Failed to enqueue WhatsApp notification in Firestore:', err?.message || err);
    }
  }

  return notifId;
}

export async function sendApprovedTemplate(notificationId, to, event, reference, value) {
  const response = await fetch(
    `https://graph.facebook.com/${config.whatsappApiVersion}/${config.whatsappPhoneNumberId}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.whatsappAccessToken}`,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: config.whatsappTemplateName,
          language: { code: config.whatsappTemplateLanguage },
          components: [{
            type: 'body',
            parameters: [
              { type: 'text', text: eventLabel(event) },
              { type: 'text', text: reference },
              { type: 'text', text: value }
            ]
          }]
        },
        biz_opaque_callback_data: notificationId
      })
    }
  );
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new CloudApiError('WhatsApp returned an invalid response.', response.status === 429, `http_${response.status}`);
  }
  const body = payload && typeof payload === 'object' ? payload : {};
  if (!response.ok) {
    const rawProviderCode = typeof body.error?.code === 'number' || typeof body.error?.code === 'string'
      ? String(body.error.code)
      : `http_${response.status}`;
    const providerCode = /^[A-Za-z0-9_-]{1,64}$/.test(rawProviderCode) ? rawProviderCode : `http_${response.status}`;
    const retryable = response.status === 429;
    throw new CloudApiError('WhatsApp delivery failed.', retryable, providerCode);
  }
  const messageId = body.messages?.[0]?.id;
  if (typeof messageId !== 'string' || !messageId) {
    throw new CloudApiError('WhatsApp response did not include a message identifier.', false, 'missing_message_id');
  }
  return messageId;
}

/**
 * Processes a single pending WhatsApp notification from the Firestore queue with atomic claiming.
 *
 * @param {object} [options]
 * @param {import('firebase-admin/firestore').Firestore} [options.dbInstance]
 * @param {boolean} [options.forceWorker=false] Allows executing queue in test mode
 * @returns {Promise<boolean>}
 */
export async function processWhatsAppQueueOnce({ dbInstance = null, forceWorker = false, notificationId = null } = {}) {
  if ((config.nodeEnv !== 'production' && !forceWorker) || (!hasWhatsAppConfiguration && !forceWorker)) {
    return false;
  }

  const db = dbInstance || firestore;
  if (!db) return false;

  const now = new Date();

  // 1. Query candidates from Firestore
  let candidatesSnap;
  try {
    if (notificationId) {
      const singleDoc = await db.collection('whatsappNotifications').doc(notificationId).get();
      candidatesSnap = { docs: singleDoc.exists ? [singleDoc] : [] };
    } else {
      candidatesSnap = await db.collection('whatsappNotifications')
        .where('status', 'in', ['QUEUED', 'PENDING', 'RETRY', 'SENDING', 'PROCESSING'])
        .get();
    }
  } catch (err) {
    console.error('Error fetching WhatsApp queue candidates from Firestore:', err?.message || err);
    return false;
  }

  const candidateDocs = candidatesSnap.docs.filter((doc) => {
    const d = doc.data();
    const nextAttempt = normalizeDate(d.nextAttemptAt) || new Date(0);
    const isStale = (d.status === 'SENDING' || d.status === 'PROCESSING') && nextAttempt <= now;
    const isReady = (d.status === 'QUEUED' || d.status === 'PENDING' || d.status === 'RETRY') && nextAttempt <= now && (d.attempts || 0) < maxAttempts;
    return isStale || isReady;
  });

  if (candidateDocs.length === 0) {
    return false;
  }

  const targetDoc = candidateDocs[0];
  const targetRef = targetDoc.ref;
  let claimed = null;

  // Atomic claim inside Firestore transaction
  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(targetRef);
    if (!snap.exists) return;
    const d = snap.data();
    const nextAttempt = normalizeDate(d.nextAttemptAt) || new Date(0);
    const isStale = (d.status === 'SENDING' || d.status === 'PROCESSING') && nextAttempt <= now;
    const isReady = (d.status === 'QUEUED' || d.status === 'PENDING' || d.status === 'RETRY') && nextAttempt <= now && (d.attempts || 0) < maxAttempts;

    if (!isStale && !isReady) {
      return; // Already claimed or not claimable
    }

    const currentAttempts = Number(d.attempts) || 0;
    const newAttempts = currentAttempts + 1;
    const leaseExpires = new Date(now.getTime() + leaseDurationMs);

    transaction.update(targetRef, {
      status: 'SENDING',
      attempts: newAttempts,
      nextAttemptAt: Timestamp.fromDate(leaseExpires),
      updatedAt: FieldValue.serverTimestamp()
    });

    claimed = {
      id: snap.id,
      ...d,
      attempts: newAttempts
    };
  });

  if (!claimed) {
    return true; // Contested or already claimed
  }

  const attempts = claimed.attempts;

  try {
    // If WhatsApp credentials are missing, mark as FAILED with missing integration error
    if (!hasWhatsAppConfiguration && !forceWorker) {
      throw new CloudApiError('WhatsApp Cloud API integration is not configured.', false, 'provider_not_configured');
    }

    const rawTo = claimed.recipientType === 'ADMIN'
      ? config.whatsappAdminTo
      : (claimed.phone ? String(claimed.phone).replace(/\D/g, '') : '');
    const to = rawTo.replace(/\D/g, '');

    if (!/^[1-9]\d{6,14}$/.test(to)) {
      throw new CloudApiError('Recipient phone number is unavailable or invalid.', false, 'recipient_invalid');
    }

    const value = claimed.eventValue || 'Update';
    const messageId = await sendApprovedTemplate(
      claimed.id,
      to,
      claimed.event,
      claimed.bookingReference || 'MK-JOURNEYS',
      value
    );

    await targetRef.update({
      status: 'SENT',
      providerMessageId: messageId,
      sentAt: FieldValue.serverTimestamp(),
      failedAt: null,
      lastErrorCode: null,
      updatedAt: FieldValue.serverTimestamp()
    });
  } catch (error) {
    const retryable = error instanceof CloudApiError && error.retryable;
    const failed = !retryable || attempts >= maxAttempts;
    const delayMs = Math.min(15 * 60 * 1000, 30 * 1000 * (2 ** (attempts - 1)));
    const errorCode = recordErrorCode(error);

    await targetRef.update({
      status: failed ? 'FAILED' : 'RETRY',
      nextAttemptAt: Timestamp.fromDate(new Date(Date.now() + delayMs)),
      failedAt: failed ? FieldValue.serverTimestamp() : null,
      lastErrorCode: errorCode,
      updatedAt: FieldValue.serverTimestamp()
    });

    console.error('WhatsApp notification attempt failed.', {
      notificationId: claimed.id,
      attempt: attempts,
      status: failed ? 'failed' : 'retry',
      error: errorCode
    });
  }

  return true;
}

export function statusFromProvider(value) {
  switch (value) {
    case 'sent': return 'SENT';
    case 'delivered': return 'DELIVERED';
    case 'read': return 'READ';
    case 'failed': return 'FAILED';
    default: return null;
  }
}

export function allowedPreviousStatuses(status) {
  switch (status) {
    case 'SENT':
      return ['QUEUED', 'PENDING', 'SENDING', 'PROCESSING', 'RETRY', 'FAILED'];
    case 'DELIVERED':
      return ['SENT', 'QUEUED', 'PENDING', 'SENDING', 'PROCESSING', 'RETRY', 'FAILED'];
    case 'READ':
      return ['SENT', 'DELIVERED', 'QUEUED', 'PENDING', 'SENDING', 'PROCESSING', 'RETRY', 'FAILED'];
    case 'FAILED':
      return ['QUEUED', 'PENDING', 'SENDING', 'PROCESSING', 'RETRY', 'SENT'];
    default:
      return [];
  }
}

export function verifyWhatsAppWebhookSignature(rawBody, signature) {
  if (!rawBody || !signature || !config.whatsappAppSecret) return false;
  const expected = `sha256=${createHmac('sha256', config.whatsappAppSecret).update(rawBody).digest('hex')}`;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(signature);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

export function verifyWhatsAppWebhookChallenge(mode, token) {
  if (mode !== 'subscribe' || !token || !config.whatsappVerifyToken) return false;
  const expected = Buffer.from(config.whatsappVerifyToken);
  const supplied = Buffer.from(token);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export async function processWhatsAppWebhook(body, dbInstance = null) {
  if (!body || typeof body !== 'object') return;
  const db = dbInstance || firestore;
  const entries = body.entry;
  if (!Array.isArray(entries)) return;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const changes = entry.changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      if (!change || typeof change !== 'object') continue;
      const value = change.value;
      if (!value || typeof value !== 'object') continue;
      const statuses = value.statuses;
      if (!Array.isArray(statuses)) continue;
      for (const statusRecord of statuses) {
        if (!statusRecord || typeof statusRecord !== 'object') continue;
        const statusData = statusRecord;
        if (typeof statusData.id !== 'string' || statusData.id.length > 150 || typeof statusData.status !== 'string') continue;
        const status = statusFromProvider(statusData.status);
        if (!status) continue;
        const notificationId = typeof statusData.biz_opaque_callback_data === 'string' &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(statusData.biz_opaque_callback_data)
          ? statusData.biz_opaque_callback_data
          : undefined;
        const providerError = Array.isArray(statusData.errors) ? statusData.errors[0] : undefined;
        const rawProviderCode = providerError && typeof providerError === 'object' && 'code' in providerError
          ? providerError.code
          : undefined;
        const providerCode = typeof rawProviderCode === 'string' || typeof rawProviderCode === 'number'
          ? String(rawProviderCode)
          : undefined;
        const safeProviderCode = providerCode && /^[A-Za-z0-9_-]{1,32}$/.test(providerCode) ? providerCode : undefined;

        // 1. Update in Firestore
        if (db) {
          try {
            let matchedDocs = [];
            if (statusData.id) {
              const snap = await db.collection('whatsappNotifications')
                .where('providerMessageId', '==', statusData.id)
                .get();
              matchedDocs = snap.docs;
            }
            if (matchedDocs.length === 0 && notificationId) {
              const docSnap = await db.collection('whatsappNotifications').doc(notificationId).get();
              if (docSnap.exists) matchedDocs = [docSnap];
            }

            for (const doc of matchedDocs) {
              const currentStatus = doc.data().status;
              if (allowedPreviousStatuses(status).includes(currentStatus)) {
                await doc.ref.update({
                  status,
                  providerMessageId: statusData.id,
                  ...(status === 'SENT' ? { sentAt: FieldValue.serverTimestamp() } : {}),
                  ...(status === 'DELIVERED' ? { deliveredAt: FieldValue.serverTimestamp() } : {}),
                  ...(status === 'READ' ? { readAt: FieldValue.serverTimestamp() } : {}),
                  failedAt: status === 'FAILED' ? FieldValue.serverTimestamp() : null,
                  lastErrorCode: status === 'FAILED'
                    ? (safeProviderCode === undefined ? 'provider_failed' : `provider_${safeProviderCode}`).slice(0, 64)
                    : null,
                  updatedAt: FieldValue.serverTimestamp()
                });
              }
            }
          } catch (err) {
            console.error('Failed to process WhatsApp webhook in Firestore:', err?.message || err);
          }
        }
      }
    }
  }
}

/**
 * Retrieves the latest WhatsApp notification records from Firestore for administrative display.
 *
 * @param {object} [options]
 * @param {number} [options.limit=500]
 * @param {import('firebase-admin/firestore').Firestore} [options.dbInstance]
 * @returns {Promise<Array<object>>}
 */
export async function getAdminWhatsAppNotificationsFirestore({ limit = 500, dbInstance = null } = {}) {
  const db = dbInstance || firestore;
  if (!db) return [];

  try {
    const snap = await db.collection('whatsappNotifications')
      .orderBy('createdAt', 'desc')
      .limit(limit)
      .get();

    return snap.docs.map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        bookingReference: data.bookingReference || null,
        recipientType: data.recipientType || 'CUSTOMER',
        event: data.event,
        eventValue: data.eventValue || null,
        status: data.status,
        attempts: data.attempts || 0,
        lastErrorCode: data.lastErrorCode || null,
        createdAt: normalizeDate(data.createdAt) || new Date(),
        sentAt: normalizeDate(data.sentAt),
        deliveredAt: normalizeDate(data.deliveredAt),
        readAt: normalizeDate(data.readAt),
        failedAt: normalizeDate(data.failedAt)
      };
    });
  } catch (err) {
    console.error('Failed to fetch WhatsApp notifications from Firestore:', err?.message || err);
    return [];
  }
}

export function startWhatsAppWorker() {
  if (config.nodeEnv !== 'production' || !hasWhatsAppConfiguration) return async () => undefined;
  let activeRun = null;
  const run = () => {
    if (activeRun) return;
    activeRun = processWhatsAppQueueOnce()
      .then(() => undefined)
      .catch((error) => {
        const name = error instanceof Error ? error.name : 'UnknownError';
        console.error('WhatsApp queue processing failed.', { name });
      })
      .finally(() => { activeRun = null; });
  };
  const timer = setInterval(run, 5000);
  timer.unref();
  run();
  return async () => {
    clearInterval(timer);
    if (activeRun) await activeRun;
  };
}
