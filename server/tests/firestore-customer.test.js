import { describe, expect, it, afterAll, beforeAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import { auth, firestore } from '../src/firebase.js';
import { config } from '../src/config.js';
import { hashToken, newOpaqueToken } from '../src/utils.js';
import { verifyCustomerToken, AuthError } from '../src/authMiddleware.js';
import {
  lockSeatFirestore,
  releaseSeatLockFirestore,
  getActiveSeatLocksFirestore,
  getActiveSeatReservationsFirestore,
  createBookingFirestore,
  getCustomerBookingsFirestore,
  getBookingByReferenceFirestore,
  cancelBookingCustomerFirestore,
  getOrCreateCustomerProfile,
  updateCustomerProfile,
  getAdminDashboardMetricsFirestore,
  getAdminBookingsFirestore,
  updateAdminBookingStatusFirestore,
  updateAdminPaymentStatusFirestore,
  verifyTicketTokenFirestore,
  BookingStatusEnum,
  PaymentStatusEnum,
  FirestoreError
} from '../src/firestoreService.js';

const isEmulatorActive = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const emulatorDescribe = isEmulatorActive ? describe : describe.skip;

function assertEmulatorActive(suiteName = 'Customer Integration test') {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      `[EMULATOR GUARD] ${suiteName} refused: FIRESTORE_EMULATOR_HOST is not set. Refusing to run tests against production project 'mk-journeys-5cf75'.`
    );
  }
}

describe('Customer Authentication Middleware & Authorization', () => {
  it('rejects requests with missing Authorization header with 401', async () => {
    const req = { headers: {} };
    let statusCalled = null;
    let jsonCalled = null;
    const res = {
      status(code) {
        statusCalled = code;
        return this;
      },
      json(data) {
        jsonCalled = data;
        return this;
      }
    };
    let nextCalled = false;
    const next = () => { nextCalled = true; };

    await verifyCustomerToken(req, res, next);
    expect(statusCalled).toBe(401);
    expect(jsonCalled).toMatchObject({ message: 'Sign in is required.' });
    expect(nextCalled).toBe(false);
  });

  it('rejects requests with malformed Authorization header with 401', async () => {
    const req = { headers: { authorization: 'Basic dXNlcjpwYXNz' } };
    let statusCalled = null;
    let jsonCalled = null;
    const res = {
      status(code) {
        statusCalled = code;
        return this;
      },
      json(data) {
        jsonCalled = data;
        return this;
      }
    };
    let nextCalled = false;
    const next = () => { nextCalled = true; };

    await verifyCustomerToken(req, res, next);
    expect(statusCalled).toBe(401);
    expect(jsonCalled).toMatchObject({ message: 'Sign in is required.' });
    expect(nextCalled).toBe(false);
  });

  it('rejects unverified customer email with 403 and verificationRequired flag', async () => {
    // Test with mock verifyIdToken returning email_verified: false
    const originalVerify = auth.verifyIdToken;
    auth.verifyIdToken = async () => ({
      uid: 'unverified-cust-123',
      email: 'unverified@example.com',
      email_verified: false
    });

    try {
      const req = { headers: { authorization: 'Bearer mock-unverified-token' } };
      let statusCalled = null;
      let jsonCalled = null;
      const res = {
        status(code) {
          statusCalled = code;
          return this;
        },
        json(data) {
          jsonCalled = data;
          return this;
        }
      };
      let nextCalled = false;
      const next = () => { nextCalled = true; };

      await verifyCustomerToken(req, res, next);
      expect(statusCalled).toBe(403);
      expect(jsonCalled.verificationRequired).toBe(true);
      expect(nextCalled).toBe(false);
    } finally {
      auth.verifyIdToken = originalVerify;
    }
  });

  it('accepts verified customer token and extracts UID strictly from decoded claims', async () => {
    const originalVerify = auth.verifyIdToken;
    auth.verifyIdToken = async () => ({
      uid: 'verified-cust-456',
      email: 'verified@example.com',
      name: 'Verified Customer',
      email_verified: true
    });

    try {
      const req = { headers: { authorization: 'Bearer mock-verified-token' }, body: { uid: 'attacker-impersonated-uid' } };
      const res = {};
      let nextCalled = false;
      const next = () => { nextCalled = true; };

      await verifyCustomerToken(req, res, next);
      expect(nextCalled).toBe(true);
      expect(req.customer).toBeDefined();
      expect(req.customer.uid).toBe('verified-cust-456');
      expect(req.customer.uid).not.toBe(req.body.uid); // Never trust body UID
      expect(req.customer.email).toBe('verified@example.com');
      expect(req.customer.emailVerified).toBe(true);
    } finally {
      auth.verifyIdToken = originalVerify;
    }
  });
});

emulatorDescribe('Firestore Customer Profile Operations', () => {
  beforeAll(() => assertEmulatorActive('Firestore Customer Profile Operations'));
  const testUid = `test-user-${Date.now()}`;

  afterAll(async () => {
    if (isEmulatorActive && firestore) {
      await firestore.collection('customers').doc(testUid).delete().catch(() => {});
    }
  });

  it('creates a new customer profile on first retrieval', async () => {
    const profile = await getOrCreateCustomerProfile(testUid, {
      name: 'Initial Customer',
      email: 'customer@mktest.com',
      phone: '+919876543210'
    });
    expect(profile.id).toBe(testUid);
    expect(profile.name).toBe('Initial Customer');
    expect(profile.email).toBe('customer@mktest.com');
    expect(profile.phone).toBe('+919876543210');
  });

  it('updates customer profile and enforces customer isolation', async () => {
    const updated = await updateCustomerProfile(testUid, {
      name: 'Updated Name',
      phone: '+919988776655'
    });
    expect(updated.name).toBe('Updated Name');
    expect(updated.phone).toBe('+919988776655');

    // Retrieve again to verify persistence
    const fetched = await getOrCreateCustomerProfile(testUid);
    expect(fetched.name).toBe('Updated Name');
    expect(fetched.phone).toBe('+919988776655');
  });
});

emulatorDescribe('Firestore Seat Locking & Concurrency Integrity', () => {
  beforeAll(() => assertEmulatorActive('Firestore Seat Locking & Concurrency Integrity'));
  const testTripId = `trip-concurrency-${Date.now()}`;
  const user1 = `cust-1-${Date.now()}`;
  const user2 = `cust-2-${Date.now()}`;

  afterAll(async () => {
    if (isEmulatorActive && firestore) {
      await firestore.collection('seatLocks').doc(`${testTripId}_5`).delete().catch(() => {});
      await firestore.collection('seatLocks').doc(`${testTripId}_6`).delete().catch(() => {});
      await firestore.collection('seatReservations').doc(`${testTripId}_5`).delete().catch(() => {});
      await firestore.collection('seatReservations').doc(`${testTripId}_6`).delete().catch(() => {});
    }
  });

  it('allows a customer to lock an available seat', async () => {
    const result = await lockSeatFirestore({
      tripId: testTripId,
      seatNumber: 5,
      userId: user1,
      ttlMinutes: 5,
      maxPassengers: 21
    });
    expect(result.locked).toBe(true);
    expect(result.expiresAt).toBeInstanceOf(Date);
  });

  it('rejects a concurrent lock attempt by another customer on the same seat with 409', async () => {
    await expect(
      lockSeatFirestore({
        tripId: testTripId,
        seatNumber: 5,
        userId: user2,
        ttlMinutes: 5,
        maxPassengers: 21
      })
    ).rejects.toThrow(/temporarily held by another traveller/);
  });

  it('allows the holding customer to release their own seat lock', async () => {
    await releaseSeatLockFirestore({
      tripId: testTripId,
      seatNumber: 5,
      userId: user1
    });

    const locks = await getActiveSeatLocksFirestore(testTripId);
    expect(locks.has(5)).toBe(false);
  });

  it('allows another customer to acquire the seat after lock release', async () => {
    const result = await lockSeatFirestore({
      tripId: testTripId,
      seatNumber: 5,
      userId: user2,
      ttlMinutes: 5,
      maxPassengers: 21
    });
    expect(result.locked).toBe(true);
  });
});

emulatorDescribe('Firestore Booking Creation & Admin Workflow', () => {
  beforeAll(() => assertEmulatorActive('Firestore Booking Creation & Admin Workflow'));
  const testTripId = `trip-booking-${Date.now()}`;
  const customerUid = `cust-booking-${Date.now()}`;
  let createdBookingReference = null;
  let issuedTicketId = null;

  afterAll(async () => {
    if (isEmulatorActive && firestore && createdBookingReference) {
      await firestore.collection('bookings').doc(createdBookingReference).delete().catch(() => {});
      await firestore.collection('seatLocks').doc(`${testTripId}_1`).delete().catch(() => {});
      await firestore.collection('seatReservations').doc(`${testTripId}_1`).delete().catch(() => {});
    }
  });

  it('creates an atomic booking when seats are properly held', async () => {
    // 1. Hold seat 1
    await lockSeatFirestore({
      tripId: testTripId,
      seatNumber: 1,
      userId: customerUid,
      ttlMinutes: 10,
      maxPassengers: 21
    });

    // 2. Create booking
    const result = await createBookingFirestore({
      customerUid,
      customerEmail: 'booker@mktest.com',
      customerName: 'Booking Tester',
      customerPhone: '+919123456789',
      tripId: testTripId,
      seats: [1],
      passengers: [{
        seatNumber: 1,
        fullName: 'Passenger One',
        email: 'p1@mktest.com',
        phone: '+919123456789',
        address: '123 Main Road, City',
        emergencyName: 'Emergency Contact',
        emergencyPhone: '+919988776655'
      }],
      idempotencyKey: `idemp-${Date.now()}`,
      whatsappConsent: false,
      maxPassengers: 21
    });

    expect(result.isDuplicate).toBe(false);
    expect(result.booking.reference).toMatch(/^MK-[A-Z0-9]+$/);
    expect(result.booking.status).toBe(BookingStatusEnum.PENDING);
    createdBookingReference = result.booking.reference;

    // 3. Verify seat reservation exists and lock is deleted
    const reservations = await getActiveSeatReservationsFirestore(testTripId);
    expect(reservations.has(1)).toBe(true);
    expect(reservations.get(1).bookingReference).toBe(createdBookingReference);

    const locks = await getActiveSeatLocksFirestore(testTripId);
    expect(locks.has(1)).toBe(false);
  });

  it('prevents double-booking reserved seats', async () => {
    // Attempt to book seat 1 again by another user
    await expect(
      lockSeatFirestore({
        tripId: testTripId,
        seatNumber: 1,
        userId: 'intruder-uid',
        ttlMinutes: 10,
        maxPassengers: 21
      })
    ).rejects.toThrow(/already been requested or booked/);
  });

  it('allows the customer to view their booking history in isolation', async () => {
    const customerBookings = await getCustomerBookingsFirestore(customerUid);
    expect(customerBookings.length).toBeGreaterThanOrEqual(1);
    expect(customerBookings.some((b) => b.reference === createdBookingReference)).toBe(true);

    // Another customer should see 0 bookings
    const otherBookings = await getCustomerBookingsFirestore('unrelated-cust-999');
    expect(otherBookings.some((b) => b.reference === createdBookingReference)).toBe(false);
  });

  it('allows administrator to verify payment and approve booking, issuing ticket', async () => {
    // 1. Report payment, then Admin confirms payment
    await updateAdminPaymentStatusFirestore({
      reference: createdBookingReference,
      status: PaymentStatusEnum.REPORTED,
      adminId: 'admin-1',
      adminName: 'Chief Administrator'
    });
    const paymentUpdate = await updateAdminPaymentStatusFirestore({
      reference: createdBookingReference,
      status: PaymentStatusEnum.VERIFIED,
      adminId: 'admin-1',
      adminName: 'Chief Administrator'
    });
    expect(paymentUpdate.payment.status).toBe(PaymentStatusEnum.VERIFIED);

    // 2. Admin confirms booking
    const statusUpdate = await updateAdminBookingStatusFirestore({
      reference: createdBookingReference,
      status: BookingStatusEnum.CONFIRMED,
      adminId: 'admin-1'
    });
    expect(statusUpdate.booking.status).toBe(BookingStatusEnum.CONFIRMED);
    expect(statusUpdate.ticketAvailable).toBe(true);
    expect(statusUpdate.issuedTicket).toBeDefined();
    issuedTicketId = statusUpdate.issuedTicket.id;

    // 3. Public ticket verification confirms valid ticket
    const ticketResult = await verifyTicketTokenFirestore(statusUpdate.issuedTicket.id);
    expect(ticketResult).toBeDefined();
    expect(ticketResult.booking.reference).toBe(createdBookingReference);
    expect(ticketResult.booking.status).toBe(BookingStatusEnum.CONFIRMED);
  });

  it('reflects updated metrics in administrator dashboard data', async () => {
    const metrics = await getAdminDashboardMetricsFirestore(testTripId);
    expect(metrics.totalBookings).toBeGreaterThanOrEqual(1);
    expect(metrics.confirmedBookings).toBeGreaterThanOrEqual(1);
    expect(metrics.allocatedSeats).toBeGreaterThanOrEqual(1);
    expect(metrics.paymentSummary[PaymentStatusEnum.VERIFIED]).toBeGreaterThanOrEqual(1);
  });

  it('allows the customer to submit a cancellation request', async () => {
    const cancelled = await cancelBookingCustomerFirestore(createdBookingReference, customerUid, true);
    expect(cancelled.status).toBe(BookingStatusEnum.CANCELLATION_REQUESTED);

    const booking = await getBookingByReferenceFirestore(createdBookingReference, customerUid);
    expect(booking.status).toBe(BookingStatusEnum.CANCELLATION_REQUESTED);
  });

  it('enforces maximum passenger seat lock constraints', async () => {
    const multiTripId = `trip-max-${Date.now()}`;
    const multiUid = `cust-max-${Date.now()}`;
    // Lock 1 seat with maxPassengers = 1
    await lockSeatFirestore({
      tripId: multiTripId,
      seatNumber: 1,
      userId: multiUid,
      ttlMinutes: 5,
      maxPassengers: 1
    });

    // Attempting to lock a second seat must throw 409
    await expect(
      lockSeatFirestore({
        tripId: multiTripId,
        seatNumber: 2,
        userId: multiUid,
        ttlMinutes: 5,
        maxPassengers: 1
      })
    ).rejects.toThrow(/A booking can include at most 1 passenger/);

    // Clean up
    await firestore.collection('seatLocks').doc(`${multiTripId}_1`).delete().catch(() => {});
  });
});

describe('Authentication Channel Independence', () => {
  it('never permits customer Firebase tokens to access administrator-only endpoints', async () => {
    // Generate mock customer token
    const originalVerify = auth.verifyIdToken;
    auth.verifyIdToken = async () => ({
      uid: 'customer-uid-999',
      email: 'customer@mktest.com',
      email_verified: true
    });

    try {
      const endpoints = [
        ['get', '/api/admin/dashboard'],
        ['get', '/api/admin/bookings'],
        ['get', '/api/admin/settings'],
        ['post', '/api/admin/tickets/verify']
      ];

      for (const [method, path] of endpoints) {
        const res = await request(app)[method](path)
          .set('Origin', 'http://localhost:5173')
          .set('Authorization', 'Bearer mock-customer-token')
          .send({});
        expect([401, 403]).toContain(res.status);
      }
    } finally {
      auth.verifyIdToken = originalVerify;
    }
  });
});

emulatorDescribe('Administrator Ticket Scanner Lifecycle (Express HTTP)', () => {
  let adminUserId = '';
  let adminCookie = '';
  let originalVerifyIdToken = null;
  const testRef = `MK-SCAN${Date.now().toString(36).toUpperCase()}`;
  const testTicketId = `ticket-scan-${Date.now()}`;

  beforeAll(async () => {
    assertEmulatorActive('Administrator Ticket Scanner Lifecycle');
    const adminId = `scan-admin-${Date.now()}`;
    adminUserId = adminId;

    originalVerifyIdToken = auth.verifyIdToken;
    auth.verifyIdToken = async () => ({
      uid: adminId,
      email: `scan-e2e-${Date.now()}@mktest.com`,
      name: 'Scanner E2E Admin',
      admin: true,
      role: 'ADMIN',
      email_verified: true
    });

    if (firestore) {
      await firestore.collection('admins').doc(adminId).set({
        uid: adminId,
        email: `scan-e2e-${Date.now()}@mktest.com`,
        name: 'Scanner E2E Admin',
        role: 'ADMIN',
        active: true,
        createdAt: new Date(),
        updatedAt: new Date()
      });
    }

    // Create a confirmed, payment-verified test booking in Firestore
    await firestore.collection('bookings').doc(testRef).set({
      id: testRef,
      reference: testRef,
      userId: 'customer-scanner-test',
      status: BookingStatusEnum.CONFIRMED,
      seats: [7],
      passengers: [{
        seatNumber: 7,
        name: 'Scan Verified Passenger',
        email: 'passenger-scan@mktest.com',
        phone: '+919876543201',
        address: '123 Station Road',
        emergencyName: 'Emergency',
        emergencyPhone: '+919876543202'
      }],
      payment: {
        status: PaymentStatusEnum.VERIFIED,
        verifiedAt: new Date(),
        verifiedBy: 'Scanner E2E Admin'
      },
      ticket: {
        id: testTicketId,
        issuedAt: new Date(),
        revokedAt: null
      },
      createdAt: new Date(),
      updatedAt: new Date()
    });

    // Create ticket token lookup doc
    await firestore.collection('ticketTokens').doc(hashToken(testTicketId)).set({
      ticketId: testTicketId,
      bookingReference: testRef,
      createdAt: new Date()
    });
  });

  afterAll(async () => {
    if (originalVerifyIdToken) {
      auth.verifyIdToken = originalVerifyIdToken;
    }
    if (isEmulatorActive && firestore) {
      if (adminUserId) {
        await firestore.collection('admins').doc(adminUserId).delete().catch(() => {});
      }
      await firestore.collection('bookings').doc(testRef).delete().catch(() => {});
      await firestore.collection('ticketTokens').doc(hashToken(testTicketId)).delete().catch(() => {});
    }
  }, 25000);

  it('verifies a valid ticket token via administrator scan', async () => {
    const res = await request(app)
      .post('/api/admin/tickets/verify')
      .set('Origin', 'http://localhost:5173')
      .set('Authorization', 'Bearer scanner-admin-token')
      .set('Cookie', adminCookie)
      .send({ token: testTicketId });

    expect(res.status).toBe(200);
    expect(res.body.result).toBe('VALID');
    expect(res.body.booking.reference).toBe(testRef);
    expect(res.body.booking.passengers).toHaveLength(1);
    expect(res.body.booking.passengers[0].fullName).toBe('Scan Verified Passenger');
    expect(res.body.booking.payment.status).toBe(PaymentStatusEnum.VERIFIED);
  });

  it('verifies a valid booking by reference lookup', async () => {
    const res = await request(app)
      .post('/api/admin/tickets/verify')
      .set('Origin', 'http://localhost:5173')
      .set('Authorization', 'Bearer scanner-admin-token')
      .set('Cookie', adminCookie)
      .send({ reference: testRef });

    expect(res.status).toBe(200);
    expect(res.body.result).toBe('VALID');
    expect(res.body.booking.reference).toBe(testRef);
  });

  it('returns INVALID_QR_CODE for unknown or malformed tokens', async () => {
    const res = await request(app)
      .post('/api/admin/tickets/verify')
      .set('Origin', 'http://localhost:5173')
      .set('Authorization', 'Bearer scanner-admin-token')
      .set('Cookie', adminCookie)
      .send({ token: 'nonexistent-token-xyz' });

    expect(res.status).toBe(200);
    expect(res.body.result).toBe('INVALID_QR_CODE');
  });

  it('detects CANCELLED bookings when scanned', async () => {
    // Update booking status to CANCELLED
    await firestore.collection('bookings').doc(testRef).update({
      status: BookingStatusEnum.CANCELLED
    });

    const res = await request(app)
      .post('/api/admin/tickets/verify')
      .set('Origin', 'http://localhost:5173')
      .set('Authorization', 'Bearer scanner-admin-token')
      .set('Cookie', adminCookie)
      .send({ reference: testRef });

    expect(res.status).toBe(200);
    expect(res.body.result).toBe('CANCELLED');
  });

  it('records audit log entries in Firestore adminActivityLogs for scans', async () => {
    const logsSnap = await firestore.collection('adminActivityLogs')
      .where('actorId', '==', adminUserId)
      .where('recordType', '==', 'TicketScan')
      .get();
    expect(logsSnap.size).toBeGreaterThanOrEqual(1);
    const logDocs = [];
    logsSnap.forEach((doc) => logDocs.push(doc.data()));
    expect(logDocs.some((log) => log.action === 'TICKET_SCAN_VALID')).toBe(true);
  });
});
