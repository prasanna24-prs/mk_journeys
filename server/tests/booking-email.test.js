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

emulatorDescribe('Stage 3: New Booking Email Notifications (E2E Integration)', () => {
  const origin = config.webOrigins[0] || 'http://localhost:5173';
  let originalVerifyIdToken = null;

  beforeAll(async () => {
    if (!firestore) return;

    originalVerifyIdToken = auth.verifyIdToken;
    const existingVerify = auth.verifyIdToken;
    auth.verifyIdToken = async (token, checkRevoked) => {
      if (typeof token === 'string' && token.includes('booking-email')) {
        if (token.includes('no-email')) {
          return {
            uid: 'cust-booking-email-no-email',
            email: '',
            name: 'No Email Customer',
            email_verified: true
          };
        }
        const uid = token.replace('token-', '').trim();
        return {
          uid,
          email: `${uid}@example.test`,
          name: 'Stage 3 Customer',
          email_verified: true
        };
      }
      if (typeof existingVerify === 'function') {
        return existingVerify(token, checkRevoked);
      }
      throw new Error('Unauthorized');
    };

    // Ensure seats 17..20 exist and are enabled for our tests
    const batch = firestore.batch();
    for (const n of [17, 18, 19, 20]) {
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
  });

  afterAll(async () => {
    if (auth && originalVerifyIdToken) {
      auth.verifyIdToken = originalVerifyIdToken;
    }
    if (isEmulatorActive && firestore) {
      for (const n of [17, 18, 19, 20]) {
        await firestore.collection('seatLocks').doc(`${CANONICAL_TRIP_ID}_${n}`).delete().catch(() => {});
        await firestore.collection('seatReservations').doc(`${CANONICAL_TRIP_ID}_${n}`).delete().catch(() => {});
      }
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

    sendMail.mockReset().mockResolvedValue({ messageId: 'mock-msg-id-123' });
    verify.mockReset().mockResolvedValue(true);
    createTransport.mockReset().mockReturnValue({ sendMail, verify });
    resetMailTransporter();
    clearSentEmailKeysForTesting();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function randomPhone() {
    return `+919${Math.floor(100000000 + Math.random() * 900000000)}`;
  }

  async function cleanSeat(seatNum) {
    await firestore.collection('seatLocks').doc(`${CANONICAL_TRIP_ID}_${seatNum}`).delete().catch(() => {});
    await firestore.collection('seatReservations').doc(`${CANONICAL_TRIP_ID}_${seatNum}`).delete().catch(() => {});
    await firestore.collection('trips').doc(CANONICAL_TRIP_ID).collection('seats').doc(String(seatNum)).set({
      number: seatNum,
      enabled: true,
      row: Math.ceil(seatNum / 3),
      side: seatNum % 3 === 1 ? 'LEFT' : (seatNum % 3 === 2 ? 'RIGHT' : 'WINDOW'),
      type: 'REGULAR',
      updatedAt: new Date()
    }, { merge: true }).catch(() => {});
  }

  it('triggers customer and admin emails on successful booking creation', async () => {
    const custUid = `cust-booking-email-1-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const custEmail = `${custUid}@example.test`;
    const custAuth = `Bearer token-${custUid}`;
    const seatNumber = 17;

    await cleanSeat(seatNumber);
    await firestore.collection('userTripLocks').doc(`${CANONICAL_TRIP_ID}_${custUid}`).delete().catch(() => {});

    // Lock seat
    const lockRes = await request(app)
      .post('/api/seats/lock')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send({ seatNumber });
    expect(lockRes.status).toBe(200);

    const idempotencyKey = `idemp-success-${Date.now()}-${randomUUID()}`;
    const passengerEmail = `pass-${randomUUID()}@example.test`;
    const passengerPhone = randomPhone();
    const bookingRes = await request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send({
        seats: [seatNumber],
        passengers: [{
          seatNumber,
          fullName: 'Vikram Singh',
          email: passengerEmail,
          phone: passengerPhone,
          address: 'Jaipur, Rajasthan',
          emergencyName: 'Emergency Contact',
          emergencyPhone: randomPhone()
        }],
        idempotencyKey,
        whatsappConsent: false
      });

    expect(bookingRes.status).toBe(201);
    expect(bookingRes.body.booking).toBeDefined();
    const reference = bookingRes.body.booking.reference;

    // Allow non-blocking promise microtasks to settle
    await new Promise((r) => setTimeout(r, 100));

    expect(sendMail).toHaveBeenCalledTimes(2);

    // Verify Customer Email (must NOT expose passenger mobile numbers)
    const customerCall = sendMail.mock.calls.find((call) => call[0].to === custEmail);
    expect(customerCall).toBeDefined();
    expect(customerCall[0].subject).toBe(`MK JOURNEYS — Booking Request Received [Ref: ${reference}]`);
    expect(customerCall[0].text).toContain(reference);
    expect(customerCall[0].text).toContain('Vikram Singh');
    expect(customerCall[0].text).toContain(String(seatNumber));
    expect(customerCall[0].text).toContain('NOT a confirmed ticket');
    expect(customerCall[0].text).toContain('PENDING');
    expect(customerCall[0].text).not.toContain(passengerPhone);
    expect(customerCall[0].html).toContain(reference);
    expect(customerCall[0].html).not.toContain(passengerPhone);

    // Verify Admin Email (MUST include individual passenger mobile number)
    const adminCall = sendMail.mock.calls.find((call) => call[0].to === 'mkjourneysofficial@gmail.com');
    expect(adminCall).toBeDefined();
    expect(adminCall[0].subject).toBe(`New Booking Request — ${reference} | MK JOURNEYS`);
    expect(adminCall[0].text).toContain(reference);
    expect(adminCall[0].text).toContain('Vikram Singh');
    expect(adminCall[0].text).toContain(passengerPhone);
    expect(adminCall[0].text).toContain('/admin');
    expect(adminCall[0].html).toContain('Open Admin Dashboard');
    expect(adminCall[0].html).toContain(passengerPhone);
  });

  it('does NOT trigger emails on duplicate booking response (isDuplicate === true)', async () => {
    const custUid = `cust-booking-email-2-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const custAuth = `Bearer token-${custUid}`;
    const seatNumber = 18;

    await cleanSeat(seatNumber);
    await firestore.collection('userTripLocks').doc(`${CANONICAL_TRIP_ID}_${custUid}`).delete().catch(() => {});

    const lockRes = await request(app)
      .post('/api/seats/lock')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send({ seatNumber });
    expect(lockRes.status).toBe(200);

    const idempotencyKey = `idemp-dup-${Date.now()}-${randomUUID()}`;
    const passengerEmail = `pass-${randomUUID()}@example.test`;
    const payload = {
      seats: [seatNumber],
      passengers: [{
        seatNumber,
        fullName: 'Sameer Sen',
        email: passengerEmail,
        phone: randomPhone(),
        address: 'Delhi',
        emergencyName: 'Contact',
        emergencyPhone: randomPhone()
      }],
      idempotencyKey,
      whatsappConsent: false
    };

    // First request -> creates booking, triggers emails
    const firstRes = await request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send(payload);

    expect(firstRes.status).toBe(201);
    await new Promise((r) => setTimeout(r, 100));
    expect(sendMail).toHaveBeenCalledTimes(2);

    sendMail.mockClear();

    // Replay request with same idempotencyKey -> 200 duplicate response, NO new emails
    const secondRes = await request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send(payload);

    expect(secondRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('does NOT trigger emails when booking creation fails', async () => {
    // 1. Unauthenticated request
    const unauthRes = await request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .send({});
    expect(unauthRes.status).toBe(401);
    expect(sendMail).not.toHaveBeenCalled();

    // 2. Invalid seats payload
    const custUid = `cust-booking-email-fail-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const custAuth = `Bearer token-${custUid}`;
    const invalidRes = await request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send({
        seats: [99], // out of bounds
        passengers: [{
          seatNumber: 99,
          fullName: 'Invalid Passenger',
          email: 'invalid@example.test',
          phone: randomPhone(),
          address: 'Nowhere',
          emergencyName: 'Contact',
          emergencyPhone: randomPhone()
        }],
        idempotencyKey: 'idemp-fail-1234567890123456',
        whatsappConsent: false
      });
    expect(invalidRes.status).toBe(400);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('preserves booking success (HTTP 201) even if email dispatch fails', async () => {
    const custUid = `cust-booking-email-3-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const custAuth = `Bearer token-${custUid}`;
    const seatNumber = 19;

    await cleanSeat(seatNumber);
    await firestore.collection('userTripLocks').doc(`${CANONICAL_TRIP_ID}_${custUid}`).delete().catch(() => {});

    const lockRes = await request(app)
      .post('/api/seats/lock')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send({ seatNumber });
    expect(lockRes.status).toBe(200);

    // Mock sendMail rejection (e.g. SMTP server down)
    sendMail.mockRejectedValue(Object.assign(new Error('SMTP down'), { code: 'ECONNREFUSED' }));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const idempotencyKey = `idemp-smtp-fail-${Date.now()}-${randomUUID()}`;
    const passengerEmail = `pass-${randomUUID()}@example.test`;
    const bookingRes = await request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send({
        seats: [seatNumber],
        passengers: [{
          seatNumber,
          fullName: 'Ananya Roy',
          email: passengerEmail,
          phone: randomPhone(),
          address: 'Kolkata',
          emergencyName: 'Contact',
          emergencyPhone: randomPhone()
        }],
        idempotencyKey,
        whatsappConsent: false
      });

    // Booking creation MUST still succeed!
    expect(bookingRes.status).toBe(201);
    expect(bookingRes.body.booking.reference).toBeDefined();

    await new Promise((r) => setTimeout(r, 100));
    expect(sendMail).toHaveBeenCalledTimes(2);
    expect(errorSpy).toHaveBeenCalled();
  });

  it('handles customer without email gracefully without disrupting admin notification or booking', async () => {
    const custAuth = 'Bearer token-booking-email-no-email';
    const seatNumber = 20;

    await cleanSeat(seatNumber);
    await firestore.collection('userTripLocks').doc(`${CANONICAL_TRIP_ID}_cust-booking-email-no-email`).delete().catch(() => {});

    const lockRes = await request(app)
      .post('/api/seats/lock')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send({ seatNumber });
    expect(lockRes.status).toBe(200);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const idempotencyKey = `idemp-no-email-${Date.now()}-${randomUUID()}`;
    const passengerEmail = `pass-${randomUUID()}@example.test`;
    const bookingRes = await request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send({
        seats: [seatNumber],
        passengers: [{
          seatNumber,
          fullName: 'Karan Mehra',
          email: passengerEmail,
          phone: randomPhone(),
          address: 'Mumbai',
          emergencyName: 'Contact',
          emergencyPhone: randomPhone()
        }],
        idempotencyKey,
        whatsappConsent: false
      });

    expect(bookingRes.status).toBe(201);
    await new Promise((r) => setTimeout(r, 100));

    // Admin email is still sent even though customer email was missing
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'mkjourneysofficial@gmail.com'
    }));
    expect(warnSpy).toHaveBeenCalled();
  });

  it('deterministically proves HTTP response waits for email promise to settle (deferred resolution and rejection)', async () => {
    const custUid = `cust-booking-email-await-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const custAuth = `Bearer token-${custUid}`;
    const seatNumber = 17;

    await cleanSeat(seatNumber);
    await firestore.collection('userTripLocks').doc(`${CANONICAL_TRIP_ID}_${custUid}`).delete().catch(() => {});

    const lockRes = await request(app)
      .post('/api/seats/lock')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send({ seatNumber });
    expect(lockRes.status).toBe(200);

    // Scenario A: Email operation remains pending -> verify response has NOT completed -> resolve -> verify 201 response
    let resolveSendMailInvoked;
    const sendMailInvokedPromise = new Promise((resolve) => {
      resolveSendMailInvoked = resolve;
    });

    let resolveEmail;
    const pendingEmailPromise = new Promise((resolve) => {
      resolveEmail = resolve;
    });

    sendMail.mockImplementation(() => {
      if (resolveSendMailInvoked) resolveSendMailInvoked();
      return pendingEmailPromise;
    });

    const idempotencyKey = `idemp-await-${Date.now()}-${randomUUID()}`;
    const passengerEmail = `pass-${randomUUID()}@example.test`;

    let responseSettled = false;
    let responseResult = null;

    const requestPromise = request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send({
        seats: [seatNumber],
        passengers: [{
          seatNumber,
          fullName: 'Awaited Passenger',
          email: passengerEmail,
          phone: randomPhone(),
          address: 'Bengaluru',
          emergencyName: 'Contact',
          emergencyPhone: randomPhone()
        }],
        idempotencyKey,
        whatsappConsent: false
      })
      .then((res) => {
        responseSettled = true;
        responseResult = res;
        return res;
      });

    // Wait deterministically until sendMail is entered
    await sendMailInvokedPromise;

    // 1. Verify response has NOT completed while email remains pending
    expect(responseSettled).toBe(false);
    expect(responseResult).toBeNull();
    expect(sendMail).toHaveBeenCalled();

    // 2. Resolve email promise
    resolveEmail({ messageId: 'mock-resolved-id' });

    // 3. Await HTTP request completion and verify HTTP 201 response
    const bookingRes = await requestPromise;
    expect(responseSettled).toBe(true);
    expect(bookingRes.status).toBe(201);
    expect(bookingRes.body.booking.reference).toBeDefined();

    // 4. Verify Firestore booking document is committed
    const bookingDoc = await firestore.collection('bookings').doc(bookingRes.body.booking.reference).get();
    expect(bookingDoc.exists).toBe(true);
    expect(bookingDoc.data().status).toBe('PENDING');

    // Scenario B: Repeat with email rejection -> verify response waits -> reject -> verify original successful 201 preserved
    const seatNumber2 = 18;
    await cleanSeat(seatNumber2);
    await firestore.collection('userTripLocks').doc(`${CANONICAL_TRIP_ID}_${custUid}`).delete().catch(() => {});

    const lockRes2 = await request(app)
      .post('/api/seats/lock')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send({ seatNumber: seatNumber2 });
    expect(lockRes2.status).toBe(200);

    let resolveRejectSendMailInvoked;
    const rejectSendMailInvokedPromise = new Promise((resolve) => {
      resolveRejectSendMailInvoked = resolve;
    });

    let rejectEmail;
    const pendingRejectPromise = new Promise((_, reject) => {
      rejectEmail = reject;
    });

    sendMail.mockImplementation(() => {
      if (resolveRejectSendMailInvoked) resolveRejectSendMailInvoked();
      return pendingRejectPromise;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let rejectResponseSettled = false;
    let rejectResponseResult = null;

    const idempotencyKey2 = `idemp-reject-${Date.now()}-${randomUUID()}`;
    const passengerEmail2 = `pass-${randomUUID()}@example.test`;

    const rejectRequestPromise = request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .set('Authorization', custAuth)
      .send({
        seats: [seatNumber2],
        passengers: [{
          seatNumber: seatNumber2,
          fullName: 'Reject Passenger',
          email: passengerEmail2,
          phone: randomPhone(),
          address: 'Bengaluru',
          emergencyName: 'Contact',
          emergencyPhone: randomPhone()
        }],
        idempotencyKey: idempotencyKey2,
        whatsappConsent: false
      })
      .then((res) => {
        rejectResponseSettled = true;
        rejectResponseResult = res;
        return res;
      });

    // Wait deterministically until sendMail is entered
    await rejectSendMailInvokedPromise;

    // Verify response has NOT completed while email remains pending
    expect(rejectResponseSettled).toBe(false);
    expect(rejectResponseResult).toBeNull();

    // Reject the email promise with simulated SMTP error
    rejectEmail(Object.assign(new Error('Simulated SMTP drop'), { code: 'ECONNRESET' }));

    // Await HTTP request completion
    const rejectBookingRes = await rejectRequestPromise;
    expect(rejectResponseSettled).toBe(true);
    expect(rejectBookingRes.status).toBe(201);
    expect(rejectBookingRes.body.booking.reference).toBeDefined();

    // Verify Firestore booking document is committed (no rollback)
    const bookingDoc2 = await firestore.collection('bookings').doc(rejectBookingRes.body.booking.reference).get();
    expect(bookingDoc2.exists).toBe(true);
    expect(bookingDoc2.data().status).toBe('PENDING');

    // Confirm error was logged
    expect(errorSpy).toHaveBeenCalled();
  });

  it('does not create any database records for email deduplication', async () => {
    const collections = await firestore.listCollections();
    const collectionIds = collections.map((col) => col.id);
    expect(collectionIds).not.toContain('emailDedupe');
    expect(collectionIds).not.toContain('emailLogs');
    expect(collectionIds).not.toContain('emailOutbox');
  });
});
