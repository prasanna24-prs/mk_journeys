import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app.js';
import { config } from '../src/config.js';
import { auth, firestore } from '../src/firebase.js';
import { CANONICAL_TRIP_ID, defaultAdminSettings } from '../src/settingsSchema.js';
import { bookingReference, hashToken, newOpaqueToken } from '../src/utils.js';

const isEmulatorActive = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const emulatorDescribe = isEmulatorActive ? describe : describe.skip;

emulatorDescribe('Stage 14D: Administrator ticket scanning & management (Firestore)', () => {
  const rawToken = newOpaqueToken();
  const ticketId = `ticket-${randomUUID()}`;
  const adminSessionToken = `token-admin-${randomUUID()}`;
  const customerSessionToken = `token-cust-${randomUUID()}`;
  const otherCustomerSessionToken = `token-other-${randomUUID()}`;
  const reference = bookingReference();
  const scannerSeatNumbers = [1, 2];
  const customerSeatNumber = 3;
  const origin = config.webOrigins[0] || 'http://localhost:5173';

  const adminUid = `scan-admin-${Date.now()}`;
  const customerUid = `scan-cust-${Date.now()}`;
  const otherCustomerUid = `scan-other-${Date.now()}`;

  let customerBookingReference = '';
  let customerBookingId = '';
  let originalVerifyIdToken = null;

  beforeAll(async () => {
    if (!firestore) return;

    // 1. Mock Firebase Auth verifyIdToken
    originalVerifyIdToken = auth.verifyIdToken;
    const existingVerify = auth.verifyIdToken;
    auth.verifyIdToken = async (token, checkRevoked) => {
      if (token && typeof token === 'string' && (token.includes('booking-email') || token.includes('status-email'))) {
        return existingVerify(token, checkRevoked);
      }
      if (token === adminSessionToken || token.includes('admin')) {
        return {
          uid: adminUid,
          email: 'scan-admin@example.test',
          name: 'Scanner Test Admin',
          admin: true,
          role: 'ADMIN',
          email_verified: true
        };
      }
      if (token === otherCustomerSessionToken || token.includes('other')) {
        return {
          uid: otherCustomerUid,
          email: 'scan-other-customer@example.test',
          name: 'Other Test Customer',
          email_verified: true
        };
      }
      return {
        uid: customerUid,
        email: 'scan-customer@example.test',
        name: 'Scanner Test Customer',
        phone: '+919876543211',
        email_verified: true
      };
    };

    // 2. Seed settings/admin
    await firestore.doc('settings/admin').set({
      bookingsEnabled: true,
      maxPassengersPerBooking: 21,
      seatLockMinutes: 5,
      allowCancellationRequests: true
    }, { merge: true });

    // Clean up residual seat locks and reservations for test isolation
    for (let n = 1; n <= 21; n++) {
      await firestore.collection('seatLocks').doc(`${CANONICAL_TRIP_ID}_${n}`).delete().catch(() => {});
      await firestore.collection('seatReservations').doc(`${CANONICAL_TRIP_ID}_${n}`).delete().catch(() => {});
    }
    await firestore.collection('userTripLocks').doc(`${CANONICAL_TRIP_ID}_${customerUid}`).delete().catch(() => {});

    // 3. Seed administrator profile
    await firestore.collection('admins').doc(adminUid).set({
      uid: adminUid,
      email: 'scan-admin@example.test',
      name: 'Scanner Test Admin',
      role: 'ADMIN',
      active: true,
      createdAt: new Date(),
      updatedAt: new Date()
    });

    // 4. Seed customer profiles
    await firestore.collection('customers').doc(customerUid).set({
      uid: customerUid,
      email: 'scan-customer@example.test',
      name: 'Scanner Test Customer',
      phone: '+919876543211',
      createdAt: new Date(),
      updatedAt: new Date()
    });
    await firestore.collection('customers').doc(otherCustomerUid).set({
      uid: otherCustomerUid,
      email: 'scan-other-customer@example.test',
      name: 'Other Test Customer',
      phone: '+919876543214',
      createdAt: new Date(),
      updatedAt: new Date()
    });

    // 5. Seed trip and 21 seats
    await firestore.collection('trips').doc(CANONICAL_TRIP_ID).set({
      name: 'Ticket scanner test trip',
      capacity: 21,
      bookingOpen: true,
      announcement: '',
      tripDate: null,
      createdAt: new Date('1900-01-01T00:00:00.000Z'),
      updatedAt: new Date()
    }, { merge: true });

    const batch = firestore.batch();
    for (let n = 1; n <= 21; n++) {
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

    // 6. Seed confirmed booking with 2 passengers and verified ticket
    const now = new Date();
    await firestore.collection('bookings').doc(reference).set({
      reference,
      tripId: CANONICAL_TRIP_ID,
      userId: customerUid,
      customerId: customerUid,
      customerName: 'Scanner Test Customer',
      customerEmail: 'scan-customer@example.test',
      customerPhone: '+919876543211',
      seats: scannerSeatNumbers,
      passengerCount: scannerSeatNumbers.length,
      status: 'CONFIRMED',
      payment: {
        status: 'VERIFIED',
        verifiedAt: now
      },
      ticket: {
        id: ticketId,
        issuedAt: new Date(Date.now() - 60_000),
        revokedAt: null
      },
      passengers: [
        {
          seatNumber: 1,
          fullName: 'Scanner Passenger 1',
          email: 'passenger-1@example.test',
          phone: '+919876543212',
          address: 'Test address 1',
          emergencyName: 'Emergency Contact 1',
          emergencyPhone: '+919876543312'
        },
        {
          seatNumber: 2,
          fullName: 'Scanner Passenger 2',
          email: 'passenger-2@example.test',
          phone: '+919876543213',
          address: 'Test address 2',
          emergencyName: 'Emergency Contact 2',
          emergencyPhone: '+919876543313'
        }
      ],
      createdAt: now,
      updatedAt: now
    });

    // 7. Seed seatReservations in Firestore
    for (const seatNum of scannerSeatNumbers) {
      await firestore.collection('seatReservations').doc(`${CANONICAL_TRIP_ID}_${seatNum}`).set({
        tripId: CANONICAL_TRIP_ID,
        seatNumber: seatNum,
        bookingReference: reference,
        customerId: customerUid,
        createdAt: now
      });
    }

    // 8. Seed ticket token
    const tokenHash = hashToken(rawToken);
    await firestore.collection('ticketTokens').doc(tokenHash).set({
      ticketId,
      bookingReference: reference,
      createdAt: now
    });
  });

  afterAll(async () => {
    if (auth && originalVerifyIdToken) {
      auth.verifyIdToken = originalVerifyIdToken;
    }
    if (isEmulatorActive && firestore) {
      await firestore.collection('admins').doc(adminUid).delete().catch(() => {});
      await firestore.collection('customers').doc(customerUid).delete().catch(() => {});
      await firestore.collection('customers').doc(otherCustomerUid).delete().catch(() => {});
      await firestore.collection('bookings').doc(reference).delete().catch(() => {});
      if (customerBookingReference) {
        await firestore.collection('bookings').doc(customerBookingReference).delete().catch(() => {});
      }
      for (let n = 1; n <= 21; n++) {
        await firestore.collection('seatLocks').doc(`${CANONICAL_TRIP_ID}_${n}`).delete().catch(() => {});
        await firestore.collection('seatReservations').doc(`${CANONICAL_TRIP_ID}_${n}`).delete().catch(() => {});
      }
      await firestore.collection('ticketTokens').doc(hashToken(rawToken)).delete().catch(() => {});
    }
  });

  const scan = (token, value) =>
    request(app)
      .post('/api/admin/tickets/verify')
      .set('Origin', origin)
      .set('Authorization', `Bearer ${token}`)
      .send(value);

  const bookingPayload = (idempotencyKey) => ({
    seats: [customerSeatNumber],
    idempotencyKey,
    passengers: [{
      seatNumber: customerSeatNumber,
      fullName: 'Booking Test Passenger',
      email: `booking-passenger-${randomUUID()}@example.test`,
      phone: '+919876543212',
      address: 'Test booking address',
      emergencyName: 'Test Emergency Contact',
      emergencyPhone: '+919876543213'
    }]
  });

  it('keeps customer booking and seat-lock actions separate from administrator management', async () => {
    const adminAuth = `Bearer ${adminSessionToken}`;
    const customerAuth = `Bearer ${customerSessionToken}`;

    const adminBooking = await request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send(bookingPayload(`admin-booking-${randomUUID()}`));
    expect(adminBooking.status).toBe(403);

    const seatDoc = await firestore.collection('trips').doc(CANONICAL_TRIP_ID).collection('seats').doc(String(customerSeatNumber)).get();
    expect(seatDoc.exists).toBe(true);
    expect(seatDoc.data().enabled).toBe(true);

    const adminLock = await request(app)
      .post('/api/seats/lock')
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ seatNumber: customerSeatNumber });
    const adminUnlock = await request(app)
      .delete('/api/seats/lock')
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ seatNumber: customerSeatNumber });
    expect(adminLock.status).toBe(403);
    expect(adminUnlock.status).toBe(403);

    const customerLock = await request(app)
      .post('/api/seats/lock')
      .set('Origin', origin)
      .set('Authorization', customerAuth)
      .send({ seatNumber: customerSeatNumber });
    expect(customerLock.status).toBe(200);

    const customerUnlock = await request(app)
      .delete('/api/seats/lock')
      .set('Origin', origin)
      .set('Authorization', customerAuth)
      .send({ seatNumber: customerSeatNumber });
    expect(customerUnlock.status).toBe(204);

    const customerRelock = await request(app)
      .post('/api/seats/lock')
      .set('Origin', origin)
      .set('Authorization', customerAuth)
      .send({ seatNumber: customerSeatNumber });
    expect(customerRelock.status).toBe(200);

    const customerBooking = await request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .set('Authorization', customerAuth)
      .send(bookingPayload(`customer-booking-${randomUUID()}`));
    expect(customerBooking.status).toBe(201);
    customerBookingReference = customerBooking.body.booking.reference;
    customerBookingId = customerBooking.body.booking.id;

    const adminBookings = await request(app)
      .get('/api/admin/bookings?page=1&pageSize=50')
      .set('Authorization', adminAuth);
    expect(adminBookings.status).toBe(200);
    expect(adminBookings.body.bookings.some((booking) => booking.reference === customerBookingReference)).toBe(true);
    expect(adminBookings.body).toMatchObject({ page: 1, pageSize: 50 });
  });

  it('scopes profile, booking history, and ticket access to the signed-in customer', async () => {
    const customerAuth = `Bearer ${customerSessionToken}`;
    const otherCustomerAuth = `Bearer ${otherCustomerSessionToken}`;

    const ownProfile = await request(app).get('/api/profile').set('Authorization', customerAuth);
    expect(ownProfile.status).toBe(200);
    expect(ownProfile.body.profile).toMatchObject({ id: customerUid, name: 'Scanner Test Customer' });

    const otherProfile = await request(app)
      .get(`/api/profile?userId=${encodeURIComponent(customerUid)}`)
      .set('Authorization', otherCustomerAuth);
    expect(otherProfile.status).toBe(200);
    expect(otherProfile.body.profile).toMatchObject({ id: otherCustomerUid, name: 'Other Test Customer' });

    const update = await request(app)
      .put('/api/profile')
      .set('Origin', origin)
      .set('Authorization', customerAuth)
      .send({ name: 'Updated Scanner Customer', phone: '+919876543219' });
    expect(update.status).toBe(200);
    expect(update.body.profile).toMatchObject({ id: customerUid, name: 'Updated Scanner Customer', phone: '+919876543219' });

    const invalidUpdate = await request(app)
      .put('/api/profile')
      .set('Origin', origin)
      .set('Authorization', customerAuth)
      .send({ name: 'X', phone: 'not-a-phone' });
    expect(invalidUpdate.status).toBe(400);

    const unchangedProfile = await request(app).get('/api/profile').set('Authorization', customerAuth);
    expect(unchangedProfile.body.profile).toMatchObject({ name: 'Updated Scanner Customer', phone: '+919876543219' });

    const [ownBookings, otherBookings, foreignBooking, ownTicket, foreignPreview, foreignDownload] = await Promise.all([
      request(app).get('/api/bookings/my-bookings').set('Authorization', customerAuth),
      request(app).get('/api/bookings/my-bookings').set('Authorization', otherCustomerAuth),
      request(app).get(`/api/bookings/${encodeURIComponent(reference)}`).set('Authorization', otherCustomerAuth),
      request(app).get(`/api/tickets/${encodeURIComponent(reference)}/preview`).set('Authorization', customerAuth),
      request(app).get(`/api/tickets/${encodeURIComponent(reference)}/preview`).set('Authorization', otherCustomerAuth),
      request(app).get(`/api/tickets/${encodeURIComponent(reference)}/download`).set('Authorization', otherCustomerAuth)
    ]);
    expect(ownBookings.status).toBe(200);
    expect(ownBookings.body.bookings.some((booking) => booking.reference === reference)).toBe(true);
    expect(otherBookings.status).toBe(200);
    expect(otherBookings.body.bookings).toHaveLength(0);
    expect(foreignBooking.status).toBe(404);
    expect(ownTicket.status).toBe(200);
    expect(ownTicket.text).toContain('logo-image');
    expect(ownTicket.text).toContain('src="data:image/png;base64,');
    expect(foreignPreview.status).toBe(404);
    expect(foreignDownload.status).toBe(404);
  });

  it('paginates admin lists, exposes payment transitions, and exports report summaries', async () => {
    const adminAuth = `Bearer ${adminSessionToken}`;

    const passengerResponse = await request(app)
      .get('/api/admin/passengers?page=1&pageSize=1&q=Booking%20Test%20Passenger')
      .set('Authorization', adminAuth);
    expect(passengerResponse.status).toBe(200);
    expect(passengerResponse.body).toMatchObject({ page: 1, pageSize: 1, total: 1 });
    expect(passengerResponse.body.passengers[0]).toMatchObject({
      name: 'Booking Test Passenger',
      seatNumber: customerSeatNumber,
      bookingStatus: 'PENDING'
    });

    const payments = await request(app)
      .get('/api/admin/payments?page=1&pageSize=50')
      .set('Authorization', adminAuth);
    expect(payments.status).toBe(200);
    const pendingPayment = payments.body.payments.find(
      (payment) => payment.bookingReference === customerBookingReference
    );
    expect(pendingPayment.allowedTransitions).toEqual(['INSTRUCTIONS_SENT', 'REPORTED']);

    const rejectedTransition = await request(app)
      .put(`/api/admin/payments/${encodeURIComponent(customerBookingReference)}/status`)
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ status: 'VERIFIED' });
    expect(rejectedTransition.status).toBe(409);

    const validTransition = await request(app)
      .put(`/api/admin/payments/${encodeURIComponent(customerBookingReference)}/status`)
      .set('Origin', origin)
      .set('Authorization', adminAuth)
      .send({ status: 'INSTRUCTIONS_SENT' });
    expect(validTransition.status).toBe(200);
    expect(validTransition.body.payment).toMatchObject({
      bookingReference: customerBookingReference,
      status: 'INSTRUCTIONS_SENT',
      verifiedBy: null,
      allowedTransitions: ['REPORTED', 'VERIFIED']
    });
    expect(validTransition.body.payment).toHaveProperty('verifiedAt');

    const summaryCsv = await request(app)
      .get('/api/admin/reports/export?format=csv&scope=summary')
      .set('Authorization', adminAuth);
    expect(summaryCsv.status).toBe(200);
    expect(summaryCsv.text).toContain('Booking status summary');
    expect(summaryCsv.text).toContain('Passenger records');
  });

  it('rejects customer access while returning all current passenger details to an admin', async () => {
    const customerResponse = await scan(customerSessionToken, { token: rawToken });
    expect(customerResponse.status).toBe(403);

    const response = await scan(adminSessionToken, { token: rawToken });
    expect(response.status).toBe(200);
    expect(response.body.result).toBe('VALID');
    expect(response.body.booking.passengers).toHaveLength(2);
    expect(response.body.booking.passengers.map((passenger) => passenger.seatNumber)).toEqual([1, 2]);
    expect(response.body.booking.passengers[0]).toMatchObject({
      fullName: 'Scanner Passenger 1',
      email: 'passenger-1@example.test',
      phone: '+919876543212',
      emergencyContactName: 'Emergency Contact 1',
      seatNumber: 1
    });
  });

  it('keeps the public verification response limited and supports manual booking-reference lookup', async () => {
    const publicResponse = await request(app).get(`/api/tickets/verify/${encodeURIComponent(rawToken)}`);
    expect(publicResponse.status).toBe(200);
    const publicPassenger = publicResponse.body.passengers.find((passenger) => passenger.seatNumber === 1);
    expect(publicPassenger).toEqual({ name: 'Sc*** Pa*** *', seatNumber: 1 });
    expect(publicResponse.body).not.toHaveProperty('ticketId');
    expect(publicPassenger).not.toHaveProperty('email');
    expect(publicPassenger).not.toHaveProperty('address');
    expect(publicResponse.body).not.toHaveProperty('payment');

    const manualResponse = await scan(adminSessionToken, { reference });
    expect(manualResponse.status).toBe(200);
    expect(manualResponse.body.result).toBe('VALID');
    expect(manualResponse.body.booking.reference).toBe(reference);
  });

  it('scans the QR verification token from an existing generated ticket preview', async () => {
    const generatedTicket = await request(app)
      .get(`/api/tickets/${encodeURIComponent(reference)}/preview`)
      .set('Authorization', `Bearer ${adminSessionToken}`);
    expect(generatedTicket.status).toBe(200);
    expect(generatedTicket.text).toContain('Secure ticket verification QR code');
    const verificationLink = generatedTicket.text.match(/href="[^"]*\/tickets\/verify\/([^"]+)"/);
    if (!verificationLink) throw new Error('Generated ticket did not include its existing QR verification link.');

    const generatedToken = decodeURIComponent(verificationLink[1]);
    const response = await scan(adminSessionToken, { token: generatedToken });
    expect(response.status).toBe(200);
    expect(response.body.result).toBe('VALID');
    expect(response.body.booking.reference).toBe(reference);
    expect(response.body.booking.passengers).toHaveLength(2);
  });

  it('returns distinct invalid, expired, revoked, cancelled, pending, and repeat-scan states', async () => {
    const invalid = await scan(adminSessionToken, { token: newOpaqueToken() });
    expect(invalid.body.result).toBe('INVALID_QR_CODE');

    const tokenDocRef = firestore.collection('ticketTokens').doc(hashToken(rawToken));
    const bookingDocRef = firestore.collection('bookings').doc(reference);

    // 1. Expired token
    await tokenDocRef.update({ expiresAt: new Date(Date.now() - 1_000) });
    expect((await scan(adminSessionToken, { token: rawToken })).body.result).toBe('EXPIRED_TOKEN');
    await tokenDocRef.update({ expiresAt: null });

    // 2. Revoked ticket
    await bookingDocRef.update({ 'ticket.revokedAt': new Date() });
    expect((await scan(adminSessionToken, { token: rawToken })).body.result).toBe('REVOKED');
    await bookingDocRef.update({ 'ticket.revokedAt': null });

    // 3. Cancelled booking
    await bookingDocRef.update({ status: 'CANCELLED', 'ticket.revokedAt': new Date() });
    expect((await scan(adminSessionToken, { token: rawToken })).body.result).toBe('CANCELLED');
    await bookingDocRef.update({ 'ticket.revokedAt': null });

    // 4. Booking pending
    await bookingDocRef.update({ status: 'PENDING' });
    expect((await scan(adminSessionToken, { token: rawToken })).body.result).toBe('BOOKING_PENDING');

    // 5. Payment pending
    await bookingDocRef.update({ status: 'CONFIRMED', 'payment.status': 'REPORTED' });
    expect((await scan(adminSessionToken, { token: rawToken })).body.result).toBe('PAYMENT_PENDING');
    await bookingDocRef.update({ 'payment.status': 'VERIFIED' });

    // 6. Repeat scan
    await scan(adminSessionToken, { token: rawToken });
    const repeatedScan = await scan(adminSessionToken, { token: rawToken });
    expect(repeatedScan.body.result).toBe('VALID');
    expect(repeatedScan.body.previousScan.result).toBe('VALID');
    expect(repeatedScan.body.previousScan.administrator).toBe('Scanner Test Admin');

    // 7. Activity log check
    const logSnap = await firestore.collection('adminActivityLogs')
      .where('recordType', '==', 'TicketScan')
      .where('recordId', '==', reference)
      .orderBy('createdAt', 'desc')
      .limit(1)
      .get();
    expect(logSnap.empty).toBe(false);
    const logData = logSnap.docs[0].data();
    expect(logData.actorId).toBe(adminUid);
    expect(logData.action).toBe('TICKET_SCAN_VALID');
    expect(logData.recordId).toBe(reference);
    expect(logData.recordId).not.toContain(rawToken);
  });
});
