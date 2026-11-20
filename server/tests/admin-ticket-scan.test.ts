import { randomUUID } from 'node:crypto';
import { BookingStatus, PaymentStatus, UserRole } from '@prisma/client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app.js';
import { config } from '../src/config.js';
import { prisma } from '../src/db.js';
import { bookingReference, hashToken, newOpaqueToken } from '../src/utils.js';

const isTestDatabase = (() => {
  try {
    return new URL(config.databaseUrl).pathname.replace(/^\/+/, '') === 'mk_journeys_test';
  } catch {
    return false;
  }
})();
const databaseDescribe = isTestDatabase ? describe : describe.skip;

databaseDescribe('administrator ticket scanning (mk_journeys_test only)', () => {
  const rawToken = newOpaqueToken();
  const adminSessionToken = newOpaqueToken();
  const customerSessionToken = newOpaqueToken();
  const otherCustomerSessionToken = newOpaqueToken();
  const reference = bookingReference();
  const scannerSeatNumbers = [1, 2] as const;
  const customerSeatNumber = 3;
  const origin = config.webOrigins[0] || 'http://localhost:5173';
  let adminId = '';
  let customerId = '';
  let otherCustomerId = '';
  let tripId = '';
  let bookingId = '';
  let customerBookingId = '';
  let customerBookingReference = '';
  let originalSettings: Array<{ key: string; value: string }> = [];

  beforeAll(async () => {
    await prisma.$connect();
    const settingKeys = ['adminSettings', 'whatsappPhone', 'bookingAnnouncement'];
    originalSettings = await prisma.appSetting.findMany({
      where: { key: { in: settingKeys } },
      select: { key: true, value: true }
    });
    await prisma.appSetting.upsert({
      where: { key: 'adminSettings' },
      create: {
        key: 'adminSettings',
        value: JSON.stringify({
          companyName: 'MK JOURNEYS', websiteName: 'MK JOURNEYS', contactEmail: '', contactPhone: '',
          whatsappPhone: '', logoDataUrl: '', maintenanceMode: false, bookingsEnabled: true,
          announcementMessage: '', maxPassengersPerBooking: 21, seatLockMinutes: 5,
          allowCancellationRequests: true, cancellationPolicy: '', ticketFooter: ''
        })
      },
      update: {
        value: JSON.stringify({
          companyName: 'MK JOURNEYS', websiteName: 'MK JOURNEYS', contactEmail: '', contactPhone: '',
          whatsappPhone: '', logoDataUrl: '', maintenanceMode: false, bookingsEnabled: true,
          announcementMessage: '', maxPassengersPerBooking: 21, seatLockMinutes: 5,
          allowCancellationRequests: true, cancellationPolicy: '', ticketFooter: ''
        })
      }
    });
    const [admin, customer, otherCustomer] = await Promise.all([
      prisma.user.create({
        data: {
          name: 'Scanner Test Admin',
          email: `scan-admin-${randomUUID()}@example.test`,
          phone: '+919876543210',
          passwordHash: 'test-password-hash',
          role: UserRole.ADMIN,
          emailVerified: true
        }
      }),
      prisma.user.create({
        data: {
          name: 'Scanner Test Customer',
          email: `scan-customer-${randomUUID()}@example.test`,
          phone: '+919876543211',
          passwordHash: 'test-password-hash',
          role: UserRole.CUSTOMER,
          emailVerified: true
        }
      }),
      prisma.user.create({
        data: {
          name: 'Other Test Customer',
          email: `scan-other-customer-${randomUUID()}@example.test`,
          phone: '+919876543214',
          passwordHash: 'test-password-hash',
          role: UserRole.CUSTOMER,
          emailVerified: true
        }
      })
    ]);
    adminId = admin.id;
    customerId = customer.id;
    otherCustomerId = otherCustomer.id;
    await prisma.session.createMany({
      data: [
        { userId: admin.id, tokenHash: hashToken(adminSessionToken), expiresAt: new Date(Date.now() + 60 * 60_000) },
        { userId: customer.id, tokenHash: hashToken(customerSessionToken), expiresAt: new Date(Date.now() + 60 * 60_000) },
        { userId: otherCustomer.id, tokenHash: hashToken(otherCustomerSessionToken), expiresAt: new Date(Date.now() + 60 * 60_000) }
      ]
    });
    const trip = await prisma.trip.create({
      data: { name: 'Ticket scanner test trip', createdAt: new Date('1900-01-01T00:00:00.000Z') }
    });
    tripId = trip.id;
    const scannerSeats = await Promise.all(scannerSeatNumbers.map((number) =>
      prisma.seat.create({ data: { tripId: trip.id, number } })
    ));
    await prisma.seat.create({ data: { tripId: trip.id, number: customerSeatNumber } });
    const booking = await prisma.booking.create({
      data: {
        reference,
        userId: customer.id,
        tripId: trip.id,
        status: BookingStatus.CONFIRMED,
        idempotencyKey: `ticket-scan-${randomUUID()}`
      }
    });
    bookingId = booking.id;
    await prisma.bookingPassenger.createMany({
      data: scannerSeats.map((seat, index) => ({
        bookingId: booking.id,
        seatId: seat.id,
        name: `Scanner Passenger ${index + 1}`,
        email: `passenger-${index + 1}@example.test`,
        phone: `+91987654321${index + 2}`,
        address: `Test address ${index + 1}`,
        emergencyName: `Emergency Contact ${index + 1}`,
        emergencyPhone: `+91987654331${index + 2}`,
        aadhaarEncrypted: 'private-test-identity-marker'
      }))
    });
    await prisma.seatReservation.createMany({
      data: scannerSeats.map((seat) => ({ tripId: trip.id, seatId: seat.id, bookingId: booking.id }))
    });
    const ticket = await prisma.ticket.create({
      data: { bookingId: booking.id, issuedAt: new Date(Date.now() - 60_000) }
    });
    await prisma.paymentRecord.create({
      data: { bookingId: booking.id, status: PaymentStatus.VERIFIED, verifiedAt: new Date() }
    });
    await prisma.ticketVerificationToken.create({
      data: { ticketId: ticket.id, tokenHash: hashToken(rawToken) }
    });
  });

  afterAll(async () => {
    if (adminId) await prisma.adminActivityLog.deleteMany({ where: { actorId: adminId } });
    if (reference) await prisma.adminActivityLog.deleteMany({ where: { recordType: 'TicketScan', recordId: reference } });
    if (customerBookingId) {
      await prisma.whatsAppNotification.deleteMany({ where: { bookingId: customerBookingId } });
      await prisma.booking.deleteMany({ where: { id: customerBookingId } });
    }
    if (bookingId) await prisma.booking.deleteMany({ where: { id: bookingId } });
    if (tripId) await prisma.seat.deleteMany({ where: { tripId } });
    if (tripId) await prisma.trip.deleteMany({ where: { id: tripId } });
    await prisma.appSetting.deleteMany({ where: { key: { in: ['adminSettings', 'whatsappPhone', 'bookingAnnouncement'] } } });
    if (originalSettings.length) await prisma.appSetting.createMany({ data: originalSettings });
    if (adminId || customerId || otherCustomerId) {
      await prisma.user.deleteMany({ where: { id: { in: [adminId, customerId, otherCustomerId].filter(Boolean) } } });
    }
    await prisma.$disconnect();
  });

  const scan = (cookieToken: string, value: Record<string, string>) =>
    request(app)
      .post('/api/admin/tickets/verify')
      .set('Origin', origin)
      .set('Cookie', `${config.cookieName}=${cookieToken}`)
      .send(value);

  const bookingPayload = (idempotencyKey: string) => ({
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
    const adminCookie = `${config.cookieName}=${adminSessionToken}`;
    const customerCookie = `${config.cookieName}=${customerSessionToken}`;
    const adminBooking = await request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .set('Cookie', adminCookie)
      .send(bookingPayload(`admin-booking-${randomUUID()}`));
    expect(adminBooking.status).toBe(403);

    const customerSeat = await prisma.seat.findUniqueOrThrow({
      where: { tripId_number: { tripId, number: customerSeatNumber } },
      include: {
        assignments: { select: { id: true } },
        passengers: { select: { id: true } },
        locks: { select: { id: true } }
      }
    });
    expect(customerSeat.enabled).toBe(true);
    expect(customerSeat.assignments).toHaveLength(0);
    expect(customerSeat.passengers).toHaveLength(0);
    expect(customerSeat.locks).toHaveLength(0);

    const adminLock = await request(app)
      .post('/api/seats/lock')
      .set('Origin', origin)
      .set('Cookie', adminCookie)
      .send({ seatNumber: customerSeatNumber });
    const adminUnlock = await request(app)
      .delete('/api/seats/lock')
      .set('Origin', origin)
      .set('Cookie', adminCookie)
      .send({ seatNumber: customerSeatNumber });
    expect(adminLock.status).toBe(403);
    expect(adminUnlock.status).toBe(403);

    const customerLock = await request(app)
      .post('/api/seats/lock')
      .set('Origin', origin)
      .set('Cookie', customerCookie)
      .send({ seatNumber: customerSeatNumber });
    expect(customerLock.status).toBe(200);

    const customerUnlock = await request(app)
      .delete('/api/seats/lock')
      .set('Origin', origin)
      .set('Cookie', customerCookie)
      .send({ seatNumber: customerSeatNumber });
    expect(customerUnlock.status).toBe(204);

    const customerRelock = await request(app)
      .post('/api/seats/lock')
      .set('Origin', origin)
      .set('Cookie', customerCookie)
      .send({ seatNumber: customerSeatNumber });
    expect(customerRelock.status).toBe(200);

    const customerBooking = await request(app)
      .post('/api/bookings')
      .set('Origin', origin)
      .set('Cookie', customerCookie)
      .send(bookingPayload(`customer-booking-${randomUUID()}`));
    expect(customerBooking.status).toBe(201);
    customerBookingId = customerBooking.body.booking.id;
    customerBookingReference = customerBooking.body.booking.reference;

    const adminBookings = await request(app)
      .get('/api/admin/bookings?page=1&pageSize=50')
      .set('Cookie', adminCookie);
    expect(adminBookings.status).toBe(200);
    expect(adminBookings.body.bookings.some((booking: { id: string }) => booking.id === customerBookingId)).toBe(true);
    expect(adminBookings.body).toMatchObject({ page: 1, pageSize: 50 });
  });

  it('scopes profile, booking history, and ticket access to the signed-in customer', async () => {
    const customerCookie = `${config.cookieName}=${customerSessionToken}`;
    const otherCustomerCookie = `${config.cookieName}=${otherCustomerSessionToken}`;

    const ownProfile = await request(app).get('/api/profile').set('Cookie', customerCookie);
    expect(ownProfile.status).toBe(200);
    expect(ownProfile.body.profile).toMatchObject({ id: customerId, name: 'Scanner Test Customer' });

    const otherProfile = await request(app)
      .get(`/api/profile?userId=${encodeURIComponent(customerId)}`)
      .set('Cookie', otherCustomerCookie);
    expect(otherProfile.status).toBe(200);
    expect(otherProfile.body.profile).toMatchObject({ id: otherCustomerId, name: 'Other Test Customer' });

    const update = await request(app)
      .put('/api/profile')
      .set('Origin', origin)
      .set('Cookie', customerCookie)
      .send({ name: 'Updated Scanner Customer', phone: '+919876543219' });
    expect(update.status).toBe(200);
    expect(update.body.profile).toMatchObject({ id: customerId, name: 'Updated Scanner Customer', phone: '+919876543219' });

    const invalidUpdate = await request(app)
      .put('/api/profile')
      .set('Origin', origin)
      .set('Cookie', customerCookie)
      .send({ name: 'X', phone: 'not-a-phone' });
    expect(invalidUpdate.status).toBe(400);
    const unchangedProfile = await request(app).get('/api/profile').set('Cookie', customerCookie);
    expect(unchangedProfile.body.profile).toMatchObject({ name: 'Updated Scanner Customer', phone: '+919876543219' });

    const [ownBookings, otherBookings, foreignBooking, ownTicket, foreignPreview, foreignDownload] = await Promise.all([
      request(app).get('/api/bookings/my-bookings').set('Cookie', customerCookie),
      request(app).get('/api/bookings/my-bookings').set('Cookie', otherCustomerCookie),
      request(app).get(`/api/bookings/${encodeURIComponent(reference)}`).set('Cookie', otherCustomerCookie),
      request(app).get(`/api/tickets/${encodeURIComponent(reference)}/preview`).set('Cookie', customerCookie),
      request(app).get(`/api/tickets/${encodeURIComponent(reference)}/preview`).set('Cookie', otherCustomerCookie),
      request(app).get(`/api/tickets/${encodeURIComponent(reference)}/download`).set('Cookie', otherCustomerCookie)
    ]);
    expect(ownBookings.status).toBe(200);
    expect(ownBookings.body.bookings.some((booking: { reference: string }) => booking.reference === reference)).toBe(true);
    expect(otherBookings.status).toBe(200);
    expect(otherBookings.body.bookings).toHaveLength(0);
    expect(foreignBooking.status).toBe(404);
    expect(ownTicket.status).toBe(200);
    expect(ownTicket.text).toContain('logo-image');
    expect(ownTicket.text).toContain('src="data:image/png;base64,');
    expect(ownTicket.text).not.toContain('passenger-1@example.test');
    expect(ownTicket.text).not.toContain('private-test-identity-marker');
    expect(foreignPreview.status).toBe(404);
    expect(foreignDownload.status).toBe(404);
  });

  it('paginates admin lists, exposes payment transitions, and exports report summaries', async () => {
    const adminCookie = `${config.cookieName}=${adminSessionToken}`;
    const passengerResponse = await request(app)
      .get('/api/admin/passengers?page=1&pageSize=1&q=Booking%20Test%20Passenger')
      .set('Cookie', adminCookie);
    expect(passengerResponse.status).toBe(200);
    expect(passengerResponse.body).toMatchObject({ page: 1, pageSize: 1, total: 1 });
    expect(passengerResponse.body.passengers[0]).toMatchObject({
      name: 'Booking Test Passenger',
      seatNumber: customerSeatNumber,
      bookingStatus: 'PENDING'
    });

    const payments = await request(app)
      .get('/api/admin/payments?page=1&pageSize=50')
      .set('Cookie', adminCookie);
    expect(payments.status).toBe(200);
    const pendingPayment = payments.body.payments.find(
      (payment: { bookingReference: string }) => payment.bookingReference === customerBookingReference
    );
    expect(pendingPayment.allowedTransitions).toEqual(['INSTRUCTIONS_SENT', 'REPORTED']);

    const rejectedTransition = await request(app)
      .put(`/api/admin/payments/${encodeURIComponent(customerBookingReference)}/status`)
      .set('Origin', origin)
      .set('Cookie', adminCookie)
      .send({ status: 'VERIFIED' });
    expect(rejectedTransition.status).toBe(409);

    const validTransition = await request(app)
      .put(`/api/admin/payments/${encodeURIComponent(customerBookingReference)}/status`)
      .set('Origin', origin)
      .set('Cookie', adminCookie)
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
      .set('Cookie', adminCookie);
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
    expect(response.body.booking.passengers.map((passenger: { seatNumber: number }) => passenger.seatNumber)).toEqual([1, 2]);
    expect(response.body.booking.passengers[0]).toMatchObject({
      fullName: 'Scanner Passenger 1',
      email: 'passenger-1@example.test',
      phone: '+919876543212',
      emergencyContactName: 'Emergency Contact 1',
      seatNumber: 1
    });
    expect(JSON.stringify(response.body)).not.toContain('private-test-identity-marker');
  });

  it('keeps the public verification response limited and supports manual booking-reference lookup', async () => {
    const publicResponse = await request(app).get(`/api/tickets/verify/${encodeURIComponent(rawToken)}`);
    expect(publicResponse.status).toBe(200);
    const publicPassenger = publicResponse.body.passengers.find((passenger: { name: string }) => passenger.name === 'Scanner Passenger 1');
    expect(publicPassenger).toEqual({ name: 'Scanner Passenger 1', seatNumber: 1 });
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
      .set('Cookie', `${config.cookieName}=${adminSessionToken}`);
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

    await prisma.ticketVerificationToken.update({
      where: { tokenHash: hashToken(rawToken) },
      data: { expiresAt: new Date(Date.now() - 1_000) }
    });
    expect((await scan(adminSessionToken, { token: rawToken })).body.result).toBe('EXPIRED_TOKEN');
    await prisma.ticketVerificationToken.update({
      where: { tokenHash: hashToken(rawToken) },
      data: { expiresAt: null }
    });

    await prisma.ticket.update({ where: { bookingId }, data: { revokedAt: new Date() } });
    expect((await scan(adminSessionToken, { token: rawToken })).body.result).toBe('REVOKED');
    await prisma.ticket.update({ where: { bookingId }, data: { revokedAt: null } });

    await prisma.booking.update({ where: { id: bookingId }, data: { status: BookingStatus.CANCELLED } });
    await prisma.ticket.update({ where: { bookingId }, data: { revokedAt: new Date() } });
    expect((await scan(adminSessionToken, { token: rawToken })).body.result).toBe('CANCELLED');
    await prisma.ticket.update({ where: { bookingId }, data: { revokedAt: null } });
    await prisma.booking.update({ where: { id: bookingId }, data: { status: BookingStatus.PENDING } });
    expect((await scan(adminSessionToken, { token: rawToken })).body.result).toBe('BOOKING_PENDING');

    await prisma.booking.update({ where: { id: bookingId }, data: { status: BookingStatus.CONFIRMED } });
    await prisma.ticket.update({ where: { bookingId }, data: { revokedAt: null } });
    await prisma.paymentRecord.update({ where: { bookingId }, data: { status: PaymentStatus.REPORTED } });
    expect((await scan(adminSessionToken, { token: rawToken })).body.result).toBe('PAYMENT_PENDING');
    await prisma.paymentRecord.update({ where: { bookingId }, data: { status: PaymentStatus.VERIFIED } });

    await scan(adminSessionToken, { token: rawToken });
    const repeatedScan = await scan(adminSessionToken, { token: rawToken });
    expect(repeatedScan.body.result).toBe('VALID');
    expect(repeatedScan.body.previousScan.result).toBe('VALID');
    expect(repeatedScan.body.previousScan.administrator).toBe('Scanner Test Admin');

    const scanLog = await prisma.adminActivityLog.findFirst({
      where: { recordType: 'TicketScan', recordId: reference },
      orderBy: { createdAt: 'desc' }
    });
    expect(scanLog?.actorId).toBe(adminId);
    expect(scanLog?.action).toBe('TICKET_SCAN_VALID');
    expect(scanLog?.recordId).toBe(reference);
    expect(scanLog?.recordId).not.toContain(rawToken);
  });
});
