import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { createTransport, sendMail, verify } = vi.hoisted(() => ({
  createTransport: vi.fn(),
  sendMail: vi.fn(),
  verify: vi.fn()
}));

vi.mock('nodemailer', () => ({
  default: { createTransport }
}));

import { app } from '../src/app.js';
import { config } from '../src/config.js';
import { auth, firestore } from '../src/firebase.js';
import { CANONICAL_TRIP_ID } from '../src/settingsSchema.js';
import { clearSentEmailKeysForTesting, resetMailTransporter } from '../src/mail.js';

const isEmulatorActive = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const emulatorDescribe = isEmulatorActive ? describe : describe.skip;

emulatorDescribe('Stage 4: Booking Approval, Payment Verification & Status Emails (E2E Integration)', () => {
  const origin = config.webOrigins[0] || 'http://localhost:5173';
  let originalVerifyIdToken = null;

  const adminAuth = 'Bearer token-status-email-admin';
  const customerAuth = 'Bearer token-status-email-customer';
  const customerEmail = 'customer-status@example.test';
  const customerUid = 'cust-status-email-user';

  beforeAll(async () => {
    if (!firestore) return;

    originalVerifyIdToken = auth.verifyIdToken;
    const existingVerify = auth.verifyIdToken;
    auth.verifyIdToken = async (token, checkRevoked) => {
      if (typeof token === 'string' && token.includes('status-email')) {
        if (token.includes('admin')) {
          return {
            uid: 'admin-status-email-runner',
            email: 'admin-status@mkjourneys.com',
            name: 'Status Email Admin',
            admin: true,
            role: 'ADMIN',
            email_verified: true
          };
        }
        return {
          uid: customerUid,
          email: customerEmail,
          name: 'Status Test Customer',
          email_verified: true
        };
      }
      if (typeof existingVerify === 'function') {
        return existingVerify(token, checkRevoked);
      }
      throw new Error('Unauthorized');
    };

    // Ensure dedicated seats 13..16 exist and are enabled
    const batch = firestore.batch();
    for (const n of [13, 14, 15, 16]) {
      const seatRef = firestore.collection('trips').doc(CANONICAL_TRIP_ID).collection('seats').doc(String(n));
      batch.set(seatRef, {
        number: n,
        enabled: true,
        row: Math.ceil(n / 3),
        side: n % 3 === 1 ? 'LEFT' : (n % 3 === 2 ? 'RIGHT' : 'WINDOW'),
        type: 'REGULAR',
        updatedAt: new Date()
      }, { merge: true });
    }
    await batch.commit();

    // Ensure admin document exists for audit
    await firestore.collection('admins').doc('admin-status-email-runner').set({
      uid: 'admin-status-email-runner',
      email: 'admin-status@mkjourneys.com',
      name: 'Status Email Admin',
      active: true,
      role: 'ADMIN',
      updatedAt: new Date()
    }, { merge: true });
  });

  afterAll(async () => {
    if (auth && originalVerifyIdToken) {
      auth.verifyIdToken = originalVerifyIdToken;
    }
    if (isEmulatorActive && firestore) {
      for (const n of [13, 14, 15, 16]) {
        await firestore.collection('seatLocks').doc(`${CANONICAL_TRIP_ID}_${n}`).delete().catch(() => {});
        await firestore.collection('seatReservations').doc(`${CANONICAL_TRIP_ID}_${n}`).delete().catch(() => {});
      }
      await firestore.collection('admins').doc('admin-status-email-runner').delete().catch(() => {});
    }
  });

  beforeEach(() => {
    vi.stubEnv('SMTP_HOST', 'smtp.gmail.com');
    vi.stubEnv('SMTP_PORT', '587');
    vi.stubEnv('SMTP_SECURE', 'false');
    vi.stubEnv('SMTP_USER', 'mkjourneysofficial@gmail.com');
    vi.stubEnv('SMTP_PASSWORD', 'test-app-password');
    vi.stubEnv('MAIL_FROM', 'MK JOURNEYS <mkjourneysofficial@gmail.com>');
    vi.stubEnv('ADMIN_EMAIL', 'mkjourneysofficial@gmail.com');

    sendMail.mockReset().mockResolvedValue({ messageId: 'mock-msg-id-status' });
    verify.mockReset().mockResolvedValue(true);
    createTransport.mockReset().mockReturnValue({ sendMail, verify });
    resetMailTransporter();
    clearSentEmailKeysForTesting();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // Helper to create an atomic booking in Firestore directly for state transition testing
  async function seedTestBooking(reference, { status = 'PENDING', paymentStatus = 'PENDING', seatNumber = 13 } = {}) {
    const bookingDoc = {
      id: reference,
      reference,
      userId: customerUid,
      tripId: CANONICAL_TRIP_ID,
      idempotencyKey: `idemp-${reference}`,
      status,
      seats: [seatNumber],
      passengers: [{
        seatNumber,
        name: 'Status Passenger',
        fullName: 'Status Passenger',
        email: 'passenger-status@example.test',
        phone: '+919876543290'
      }],
      customerName: 'Status Test Customer',
      customerEmail: customerEmail,
      customerPhone: '+919876543291',
      payment: {
        status: paymentStatus,
        verifiedAt: paymentStatus === 'VERIFIED' ? new Date() : null,
        verifiedBy: paymentStatus === 'VERIFIED' ? 'Status Email Admin' : null
      },
      ticket: {
        id: (status === 'CONFIRMED' && paymentStatus === 'VERIFIED') ? `ticket-${randomUUID()}` : null,
        issuedAt: (status === 'CONFIRMED' && paymentStatus === 'VERIFIED') ? new Date() : null,
        revokedAt: null
      },
      createdAt: new Date(),
      updatedAt: new Date()
    };
    await firestore.collection('bookings').doc(reference).set(bookingDoc);
    await firestore.collection('seatReservations').doc(`${CANONICAL_TRIP_ID}_${seatNumber}`).set({
      tripId: CANONICAL_TRIP_ID,
      seatNumber,
      bookingReference: reference,
      userId: customerUid,
      createdAt: new Date()
    });
    return bookingDoc;
  }

  it('Transition Order 1: sends confirmation when admin confirms booking after payment was already VERIFIED', async () => {
    const ref = `MK-ORD1-${Date.now()}`;
    await seedTestBooking(ref, { status: 'PENDING', paymentStatus: 'VERIFIED', seatNumber: 13 });

    sendMail.mockClear();

    // Admin confirms booking
    const res = await request(app)
      .put(`/api/admin/bookings/${ref}/status`)
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ status: 'CONFIRMED' });

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe('CONFIRMED');
    expect(res.body.ticketAvailable).toBe(true);

    await new Promise((r) => setTimeout(r, 100));

    expect(sendMail).toHaveBeenCalledTimes(1);
    const callArgs = sendMail.mock.calls[0][0];
    expect(callArgs.to).toBe(customerEmail);
    expect(callArgs.subject).toBe(`MK JOURNEYS — Booking Confirmed & Ticket Issued [Ref: ${ref}]`);
    expect(callArgs.text).toContain(ref);
    expect(callArgs.text).toContain('CONFIRMED');
    expect(callArgs.text).toContain('VERIFIED');
    expect(callArgs.text).toContain('/booking/' + ref);
    expect(callArgs.html).toContain('Booking Confirmed!');
  });

  it('Transition Order 2: sends confirmation when admin verifies payment after booking was already CONFIRMED', async () => {
    const ref = `MK-ORD2-${Date.now()}`;
    await seedTestBooking(ref, { status: 'CONFIRMED', paymentStatus: 'REPORTED', seatNumber: 14 });

    sendMail.mockClear();

    // Admin verifies payment
    const res = await request(app)
      .put(`/api/admin/payments/${ref}/status`)
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ status: 'VERIFIED' });

    expect(res.status).toBe(200);
    expect(res.body.payment.status).toBe('VERIFIED');

    await new Promise((r) => setTimeout(r, 100));

    expect(sendMail).toHaveBeenCalledTimes(1);
    const callArgs = sendMail.mock.calls[0][0];
    expect(callArgs.to).toBe(customerEmail);
    expect(callArgs.subject).toBe(`MK JOURNEYS — Booking Confirmed & Ticket Issued [Ref: ${ref}]`);
    expect(callArgs.text).toContain(ref);
    expect(callArgs.text).toContain('CONFIRMED');
    expect(callArgs.text).toContain('VERIFIED');
  });

  it('does NOT send confirmation when payment is unverified or booking remains pending', async () => {
    const ref = `MK-NO-CONF-${Date.now()}`;
    await seedTestBooking(ref, { status: 'PENDING', paymentStatus: 'PENDING', seatNumber: 15 });

    sendMail.mockClear();

    // Admin moves to UNDER_REVIEW (payment still pending, booking not confirmed)
    const res = await request(app)
      .put(`/api/admin/bookings/${ref}/status`)
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ status: 'UNDER_REVIEW' });

    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('suppresses duplicate confirmation emails from repeated endpoint calls', async () => {
    const ref = `MK-DUP-CONF-${Date.now()}`;
    await seedTestBooking(ref, { status: 'PENDING', paymentStatus: 'VERIFIED', seatNumber: 16 });

    // First call -> confirms and sends email
    const firstRes = await request(app)
      .put(`/api/admin/bookings/${ref}/status`)
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ status: 'CONFIRMED' });

    expect(firstRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(sendMail).toHaveBeenCalledTimes(1);

    sendMail.mockClear();

    // Second call -> repeated CONFIRMED status -> duplicate suppressed, NO new email
    const secondRes = await request(app)
      .put(`/api/admin/bookings/${ref}/status`)
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ status: 'CONFIRMED' });

    expect(secondRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('sends rejection email when admin sets status to REJECTED', async () => {
    const ref = `MK-REJ-${Date.now()}`;
    await seedTestBooking(ref, { status: 'PENDING', paymentStatus: 'PENDING', seatNumber: 13 });

    sendMail.mockClear();

    const res = await request(app)
      .put(`/api/admin/bookings/${ref}/status`)
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ status: 'REJECTED' });

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe('REJECTED');

    await new Promise((r) => setTimeout(r, 100));

    expect(sendMail).toHaveBeenCalledTimes(1);
    const callArgs = sendMail.mock.calls[0][0];
    expect(callArgs.to).toBe(customerEmail);
    expect(callArgs.subject).toBe(`MK JOURNEYS — Booking Request Update [Ref: ${ref}]`);
    expect(callArgs.text).toContain(ref);
    expect(callArgs.text).toContain('REJECTED');
    expect(callArgs.text).toContain('released back to general availability');
  });

  it('sends cancellation email when admin sets status to CANCELLED', async () => {
    const ref = `MK-CANC-${Date.now()}`;
    await seedTestBooking(ref, { status: 'CONFIRMED', paymentStatus: 'VERIFIED', seatNumber: 14 });

    sendMail.mockClear();

    const res = await request(app)
      .put(`/api/admin/bookings/${ref}/status`)
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ status: 'CANCELLED' });

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe('CANCELLED');

    await new Promise((r) => setTimeout(r, 100));

    expect(sendMail).toHaveBeenCalledTimes(1);
    const callArgs = sendMail.mock.calls[0][0];
    expect(callArgs.to).toBe(customerEmail);
    expect(callArgs.subject).toBe(`MK JOURNEYS — Booking Cancelled [Ref: ${ref}]`);
    expect(callArgs.text).toContain(ref);
    expect(callArgs.text).toContain('CANCELLED');
  });

  it('does NOT send final cancellation email when customer submits a cancellation request (CANCELLATION_REQUESTED)', async () => {
    const ref = `MK-CANC-REQ-${Date.now()}`;
    await seedTestBooking(ref, { status: 'CONFIRMED', paymentStatus: 'VERIFIED', seatNumber: 15 });

    sendMail.mockClear();

    // Customer requests cancellation
    const res = await request(app)
      .post(`/api/bookings/${ref}/cancel`)
      .set('Origin', origin)
      .set('Authorization', customerAuth)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe('CANCELLATION_REQUESTED');

    await new Promise((r) => setTimeout(r, 100));
    // Must NOT send cancellation email while awaiting admin review!
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('SMTP failure does not affect admin booking status update or payment verification', async () => {
    const ref = `MK-SMTP-FAIL-${Date.now()}`;
    await seedTestBooking(ref, { status: 'PENDING', paymentStatus: 'VERIFIED', seatNumber: 16 });

    // Mock SMTP failure
    sendMail.mockRejectedValue(Object.assign(new Error('SMTP connection down'), { code: 'ECONNREFUSED' }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    // Admin confirms booking -> should still succeed with 200
    const res = await request(app)
      .put(`/api/admin/bookings/${ref}/status`)
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ status: 'CONFIRMED' });

    expect(res.status).toBe(200);
    expect(res.body.booking.status).toBe('CONFIRMED');

    // Awaited dispatch guarantees sendMail was already invoked before response completed
    expect(sendMail).toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });

  it('deterministically proves status transition response waits for email promise to settle (deferred resolution and rejection)', async () => {
    const ref = `MK-STATUS-AWAIT-${Date.now()}`;
    await seedTestBooking(ref, { status: 'PENDING', paymentStatus: 'VERIFIED', seatNumber: 13 });

    // Scenario A: Resolution deferred
    let resolveSendMailInvoked;
    const sendMailInvokedPromise = new Promise((resolve) => {
      resolveSendMailInvoked = resolve;
    });

    let resolveStatusEmail;
    const pendingStatusPromise = new Promise((resolve) => {
      resolveStatusEmail = resolve;
    });

    sendMail.mockImplementation(() => {
      if (resolveSendMailInvoked) resolveSendMailInvoked();
      return pendingStatusPromise;
    });

    let statusResponseSettled = false;
    let statusResponseResult = null;

    const statusReqPromise = request(app)
      .put(`/api/admin/bookings/${ref}/status`)
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ status: 'CONFIRMED' })
      .then((res) => {
        statusResponseSettled = true;
        statusResponseResult = res;
        return res;
      });

    // Wait deterministically until sendMail is entered
    await sendMailInvokedPromise;

    // Verify response has NOT completed while email remains pending
    expect(statusResponseSettled).toBe(false);
    expect(statusResponseResult).toBeNull();
    expect(sendMail).toHaveBeenCalled();

    // Resolve email
    resolveStatusEmail({ messageId: 'status-resolved-id' });

    const statusRes = await statusReqPromise;
    expect(statusResponseSettled).toBe(true);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.booking.status).toBe('CONFIRMED');

    const confirmedDoc = await firestore.collection('bookings').doc(ref).get();
    expect(confirmedDoc.data().status).toBe('CONFIRMED');

    // Scenario B: Rejection deferred
    const ref2 = `MK-STATUS-REJ-AWAIT-${Date.now()}`;
    await seedTestBooking(ref2, { status: 'PENDING', paymentStatus: 'VERIFIED', seatNumber: 14 });

    let resolveRejectSendMailInvoked;
    const rejectSendMailInvokedPromise = new Promise((resolve) => {
      resolveRejectSendMailInvoked = resolve;
    });

    let rejectStatusEmail;
    const pendingRejectPromise = new Promise((_, reject) => {
      rejectStatusEmail = reject;
    });

    sendMail.mockImplementation(() => {
      if (resolveRejectSendMailInvoked) resolveRejectSendMailInvoked();
      return pendingRejectPromise;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let rejResponseSettled = false;
    let rejResponseResult = null;

    const rejReqPromise = request(app)
      .put(`/api/admin/bookings/${ref2}/status`)
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ status: 'CONFIRMED' })
      .then((res) => {
        rejResponseSettled = true;
        rejResponseResult = res;
        return res;
      });

    // Wait deterministically until sendMail is entered
    await rejectSendMailInvokedPromise;

    expect(rejResponseSettled).toBe(false);
    expect(rejResponseResult).toBeNull();

    rejectStatusEmail(Object.assign(new Error('SMTP timeout'), { code: 'ETIMEDOUT' }));

    const rejRes = await rejReqPromise;
    expect(rejResponseSettled).toBe(true);
    expect(rejRes.status).toBe(200);
    expect(rejRes.body.booking.status).toBe('CONFIRMED');

    const confirmedDoc2 = await firestore.collection('bookings').doc(ref2).get();
    expect(confirmedDoc2.data().status).toBe('CONFIRMED');
    expect(errorSpy).toHaveBeenCalled();
  });

  it('does not create any Firestore database collections for email deduplication', async () => {
    const collections = await firestore.listCollections();
    const collectionIds = collections.map((col) => col.id);
    expect(collectionIds).not.toContain('emailDedupe');
    expect(collectionIds).not.toContain('emailLogs');
    expect(collectionIds).not.toContain('emailOutbox');
  });
});
