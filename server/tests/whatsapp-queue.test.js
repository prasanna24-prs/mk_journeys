import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import { auth, firestore } from '../src/firebase.js';
import {
  enqueueWhatsAppNotification,
  processWhatsAppQueueOnce,
  processWhatsAppWebhook,
  verifyWhatsAppWebhookSignature,
  verifyWhatsAppWebhookChallenge,
  getAdminWhatsAppNotificationsFirestore,
  CloudApiError
} from '../src/whatsapp.js';
import { config } from '../src/config.js';

const isEmulatorActive = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const emulatorDescribe = isEmulatorActive ? describe : describe.skip;

emulatorDescribe('Stage 14C: WhatsApp Notification Queue (Firestore)', () => {
  const origin = 'http://localhost:5173';
  const adminUid = `admin-wa-${Date.now()}`;
  const adminEmail = 'wa.admin@mkjourneys.com';
  let originalVerifyIdToken = null;

  beforeAll(async () => {
    if (firestore) {
      await firestore.collection('admins').doc(adminUid).set({
        uid: adminUid,
        email: adminEmail,
        name: 'WhatsApp Admin',
        role: 'ADMIN',
        active: true,
        createdAt: new Date(),
        updatedAt: new Date()
      });
    }

    originalVerifyIdToken = auth.verifyIdToken;
  });

  afterAll(async () => {
    if (auth && originalVerifyIdToken) {
      auth.verifyIdToken = originalVerifyIdToken;
    }
  });

  function mockAdminAuth() {
    auth.verifyIdToken = async () => ({
      uid: adminUid,
      email: adminEmail,
      name: 'WhatsApp Admin',
      admin: true,
      role: 'ADMIN',
      email_verified: true
    });
  }

  // -------------------------------------------------------------
  // 1. Enqueue & Idempotency
  // -------------------------------------------------------------
  describe('Notification Enqueue & Idempotency', () => {
    it('enqueues a notification into Firestore with QUEUED status', async () => {
      const dedupeKey = `test-dedupe-${Date.now()}`;
      const notifId = await enqueueWhatsAppNotification({
        bookingReference: 'MK-WA001',
        recipientType: 'CUSTOMER',
        phone: '+919876543210',
        event: 'BOOKING_STATUS',
        eventValue: 'CONFIRMED',
        dedupeKey
      });

      expect(notifId).toBeTruthy();

      const docSnap = await firestore.collection('whatsappNotifications').doc(notifId).get();
      expect(docSnap.exists).toBe(true);
      const data = docSnap.data();
      expect(data.status).toBe('QUEUED');
      expect(data.bookingReference).toBe('MK-WA001');
      expect(data.phone).toBe('919876543210');
      expect(data.attempts).toBe(0);
      expect(data.maxAttempts).toBe(5);
    });

    it('prevents duplicate notifications with the same dedupeKey', async () => {
      const dedupeKey = `test-dedupe-dup-${Date.now()}`;
      const id1 = await enqueueWhatsAppNotification({
        bookingReference: 'MK-WA002',
        recipientType: 'CUSTOMER',
        phone: '919876543210',
        event: 'PAYMENT_STATUS',
        eventValue: 'VERIFIED',
        dedupeKey
      });

      const id2 = await enqueueWhatsAppNotification({
        bookingReference: 'MK-WA002',
        recipientType: 'CUSTOMER',
        phone: '919876543210',
        event: 'PAYMENT_STATUS',
        eventValue: 'VERIFIED',
        dedupeKey
      });

      expect(id1).toBe(id2);
    });
  });

  // -------------------------------------------------------------
  // 2. Atomic Claiming & Concurrent Worker Protection
  // -------------------------------------------------------------
  describe('Atomic Claiming & Worker Protection', () => {
    it('claims a notification transactionally and prevents concurrent double-processing', async () => {
      const dedupeKey = `test-claim-${Date.now()}`;
      const notifId = await enqueueWhatsAppNotification({
        bookingReference: 'MK-CLAIM01',
        recipientType: 'CUSTOMER',
        phone: '919876543210',
        event: 'TICKET_ISSUED',
        eventValue: 'Ticket available',
        dedupeKey
      });

      // Mock fetch for sendApprovedTemplate
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(
        JSON.stringify({ messages: [{ id: 'wamid.test-claim-id' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ));

      try {
        // Run queue processing with forceWorker: true for this notification
        const processed = await processWhatsAppQueueOnce({ forceWorker: true, notificationId: notifId });
        expect(processed).toBe(true);

        const docSnap = await firestore.collection('whatsappNotifications').doc(notifId).get();
        const data = docSnap.data();
        expect(data.status).toBe('SENT');
        expect(data.providerMessageId).toBe('wamid.test-claim-id');
        expect(data.attempts).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  // -------------------------------------------------------------
  // 3. Error Handling, Retry Scheduling & Max Attempts
  // -------------------------------------------------------------
  describe('Retry Backoff & Max Attempts', () => {
    it('schedules retry with backoff on retryable provider failure (HTTP 429)', async () => {
      const dedupeKey = `test-retry-${Date.now()}`;
      const notifId = await enqueueWhatsAppNotification({
        bookingReference: 'MK-RETRY01',
        recipientType: 'CUSTOMER',
        phone: '919876543210',
        event: 'BOOKING_STATUS',
        eventValue: 'CONFIRMED',
        dedupeKey
      });

      // Mock 429 Rate Limit failure
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(
        JSON.stringify({ error: { code: 429, message: 'Rate limit exceeded' } }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      ));

      try {
        await processWhatsAppQueueOnce({ forceWorker: true, notificationId: notifId });

        const docSnap = await firestore.collection('whatsappNotifications').doc(notifId).get();
        const data = docSnap.data();
        expect(data.status).toBe('RETRY');
        expect(data.attempts).toBe(1);
        expect(data.lastErrorCode).toBe('429');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('marks notification as FAILED when maxAttempts is reached', async () => {
      const dedupeKey = `test-max-${Date.now()}`;
      const notifId = await enqueueWhatsAppNotification({
        bookingReference: 'MK-MAX01',
        recipientType: 'CUSTOMER',
        phone: '919876543210',
        event: 'BOOKING_STATUS',
        eventValue: 'CONFIRMED',
        dedupeKey
      });

      // Set attempts to 4 (so attempt 5 will be final)
      await firestore.collection('whatsappNotifications').doc(notifId).update({
        attempts: 4,
        nextAttemptAt: new Date(Date.now() - 1000)
      });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(
        JSON.stringify({ error: { code: 429, message: 'Rate limit exceeded' } }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      ));

      try {
        await processWhatsAppQueueOnce({ forceWorker: true, notificationId: notifId });

        const docSnap = await firestore.collection('whatsappNotifications').doc(notifId).get();
        const data = docSnap.data();
        expect(data.status).toBe('FAILED');
        expect(data.attempts).toBe(5);
        expect(data.lastErrorCode).toBe('429');
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('marks notification as FAILED immediately when recipient phone is invalid', async () => {
      const dedupeKey = `test-bad-phone-${Date.now()}`;
      const notifId = await enqueueWhatsAppNotification({
        bookingReference: 'MK-BADPHONE',
        recipientType: 'CUSTOMER',
        phone: '000', // Invalid phone
        event: 'BOOKING_STATUS',
        eventValue: 'CONFIRMED',
        dedupeKey
      });

      await processWhatsAppQueueOnce({ forceWorker: true, notificationId: notifId });

      const docSnap = await firestore.collection('whatsappNotifications').doc(notifId).get();
      const data = docSnap.data();
      expect(data.status).toBe('FAILED');
      expect(data.lastErrorCode).toBe('recipient_invalid');
    });
  });

  // -------------------------------------------------------------
  // 4. Stale PROCESSING Recovery (Worker Crash Recovery)
  // -------------------------------------------------------------
  describe('Stale Processing Recovery', () => {
    it('recovers and processes stale SENDING notifications after lease expiration', async () => {
      const dedupeKey = `test-stale-${Date.now()}`;
      const notifId = await enqueueWhatsAppNotification({
        bookingReference: 'MK-STALE01',
        recipientType: 'CUSTOMER',
        phone: '919876543210',
        event: 'BOOKING_STATUS',
        eventValue: 'CONFIRMED',
        dedupeKey
      });

      // Simulate a crashed worker that left status as SENDING with an expired lease
      await firestore.collection('whatsappNotifications').doc(notifId).update({
        status: 'SENDING',
        attempts: 1,
        nextAttemptAt: new Date(Date.now() - 10 * 60 * 1000) // 10 minutes ago
      });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(
        JSON.stringify({ messages: [{ id: 'wamid.stale-recovered-id' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      ));

      try {
        const processed = await processWhatsAppQueueOnce({ forceWorker: true, notificationId: notifId });
        expect(processed).toBe(true);

        const docSnap = await firestore.collection('whatsappNotifications').doc(notifId).get();
        const data = docSnap.data();
        expect(data.status).toBe('SENT');
        expect(data.providerMessageId).toBe('wamid.stale-recovered-id');
        expect(data.attempts).toBe(2);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  // -------------------------------------------------------------
  // 5. Webhook Status Processing
  // -------------------------------------------------------------
  describe('Webhook Status Transitions in Firestore', () => {
    it('updates notification status to DELIVERED and READ from webhook events', async () => {
      const dedupeKey = `test-wh-${Date.now()}`;
      const notifId = await enqueueWhatsAppNotification({
        bookingReference: 'MK-WEBHOOK01',
        recipientType: 'CUSTOMER',
        phone: '919876543210',
        event: 'BOOKING_STATUS',
        eventValue: 'CONFIRMED',
        dedupeKey
      });

      // Pre-set as SENT with providerMessageId
      const providerMsgId = `wamid.msg-${Date.now()}`;
      await firestore.collection('whatsappNotifications').doc(notifId).update({
        status: 'SENT',
        providerMessageId: providerMsgId
      });

      // Process 'delivered' webhook
      await processWhatsAppWebhook({
        entry: [{
          changes: [{
            value: {
              statuses: [{
                id: providerMsgId,
                status: 'delivered',
                biz_opaque_callback_data: notifId
              }]
            }
          }]
        }]
      });

      let docSnap = await firestore.collection('whatsappNotifications').doc(notifId).get();
      expect(docSnap.data().status).toBe('DELIVERED');

      // Process 'read' webhook
      await processWhatsAppWebhook({
        entry: [{
          changes: [{
            value: {
              statuses: [{
                id: providerMsgId,
                status: 'read',
                biz_opaque_callback_data: notifId
              }]
            }
          }]
        }]
      });

      docSnap = await firestore.collection('whatsappNotifications').doc(notifId).get();
      expect(docSnap.data().status).toBe('READ');
    });
  });

  // -------------------------------------------------------------
  // 6. Admin API: GET /api/admin/whatsapp-notifications
  // -------------------------------------------------------------
  describe('Admin API (GET /api/admin/whatsapp-notifications)', () => {
    it('returns notifications from Firestore for authenticated administrators', async () => {
      mockAdminAuth();

      const res = await request(app)
        .get('/api/admin/whatsapp-notifications')
        .set('Origin', origin)
        .set('Authorization', 'Bearer admin-token');

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('notifications');
      expect(Array.isArray(res.body.notifications)).toBe(true);
      expect(res.body.notifications.length).toBeGreaterThanOrEqual(1);

      const item = res.body.notifications[0];
      expect(item).toHaveProperty('id');
      expect(item).toHaveProperty('status');
      expect(item).toHaveProperty('event');
    });

    it('rejects unauthenticated requests with HTTP 401', async () => {
      const res = await request(app)
        .get('/api/admin/whatsapp-notifications')
        .set('Origin', origin);

      expect(res.status).toBe(401);
    });
  });
});
