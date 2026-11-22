import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import { auth, firestore } from '../src/firebase.js';
import { CANONICAL_TRIP_ID, defaultAdminSettings } from '../src/settingsSchema.js';

const isEmulatorActive = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const emulatorDescribe = isEmulatorActive ? describe : describe.skip;

emulatorDescribe('Stage 14B.2B: Firestore Trips, Seats & Settings API Route Cutover', () => {
  const origin = 'http://localhost:5173';
  const adminUid = `admin-cutover-${Date.now()}`;
  const customerUid = `cust-cutover-${Date.now()}`;
  let originalVerifyIdToken = null;

  beforeAll(async () => {
    // Register admin in Firestore emulator
    if (firestore) {
      await firestore.collection('admins').doc(adminUid).set({
        uid: adminUid,
        email: 'admin-cutover@mkjourneys.com',
        name: 'Cutover Admin',
        role: 'ADMIN',
        active: true,
        createdAt: new Date(),
        updatedAt: new Date()
      });

      // Ensure canonical trip doc exists in emulator for test
      await firestore.collection('trips').doc(CANONICAL_TRIP_ID).set({
        name: 'MK JOURNEYS Strangers Trip',
        bookingOpen: true,
        capacity: 21,
        announcement: 'Welcome to MK Journeys',
        tripDate: null,
        createdAt: new Date(),
        updatedAt: new Date()
      }, { merge: true });

      // Seed all 21 seats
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

      // Seed settings/admin
      await firestore.doc('settings/admin').set({
        ...defaultAdminSettings,
        companyName: 'MK JOURNEYS Cutover Test',
        announcementMessage: 'Cutover test announcement',
        whatsappPhone: '+919876543210'
      }, { merge: true });
    }

    originalVerifyIdToken = auth.verifyIdToken;
  });

  afterAll(async () => {
    if (auth && originalVerifyIdToken) {
      auth.verifyIdToken = originalVerifyIdToken;
    }
    if (isEmulatorActive && firestore) {
      await firestore.collection('admins').doc(adminUid).delete().catch(() => {});
      // clean seat locks
      for (let n = 1; n <= 21; n++) {
        await firestore.collection('seatLocks').doc(`${CANONICAL_TRIP_ID}_${n}`).delete().catch(() => {});
      }
    }
  });

  // Helper to mock auth token for customer or admin
  function mockAuthAs(role = 'admin') {
    if (role === 'admin') {
      auth.verifyIdToken = async () => ({
        uid: adminUid,
        email: 'admin-cutover@mkjourneys.com',
        name: 'Cutover Admin',
        admin: true,
        role: 'ADMIN',
        email_verified: true
      });
    } else {
      auth.verifyIdToken = async () => ({
        uid: customerUid,
        email: 'customer-cutover@example.com',
        name: 'Customer Cutover',
        email_verified: true
      });
    }
  }

  // ---------------------------------------------------------
  // 1. Customer: GET /api/seats
  // ---------------------------------------------------------
  describe('GET /api/seats', () => {
    it('returns seats layout with authoritative settings and 21 seats', async () => {
      const res = await request(app)
        .get('/api/seats')
        .set('Origin', origin);

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('bookingOpen');
      expect(res.body).toHaveProperty('seats');
      expect(Array.isArray(res.body.seats)).toBe(true);
      expect(res.body.seats.length).toBe(21);

      const seat1 = res.body.seats[0];
      expect(seat1).toHaveProperty('number', 1);
      expect(seat1).toHaveProperty('status');
      expect(seat1).toHaveProperty('row');
      expect(seat1).toHaveProperty('side');
      expect(seat1).toHaveProperty('type');
    });
  });

  // ---------------------------------------------------------
  // 2. Customer: POST /api/seats/lock & DELETE /api/seats/lock
  // ---------------------------------------------------------
  describe('POST & DELETE /api/seats/lock', () => {
    it('locks and unlocks a seat in Firestore', async () => {
      mockAuthAs('customer');

      // Lock seat 3
      const lockRes = await request(app)
        .post('/api/seats/lock')
        .set('Origin', origin)
        .set('Authorization', 'Bearer customer-cutover-token')
        .send({ seatNumber: 3 });

      expect(lockRes.status).toBe(200);
      expect(lockRes.body.locked).toBe(true);
      expect(lockRes.body).toHaveProperty('expiresAt');

      // Verify seat 3 appears locked in GET /api/seats
      const seatsRes = await request(app)
        .get('/api/seats')
        .set('Origin', origin);
      const seat3 = seatsRes.body.seats.find((s) => s.number === 3);
      expect(seat3.status).toBe('locked');

      // Unlock seat 3
      const unlockRes = await request(app)
        .delete('/api/seats/lock')
        .set('Origin', origin)
        .set('Authorization', 'Bearer customer-cutover-token')
        .send({ seatNumber: 3 });

      expect(unlockRes.status).toBe(204);

      // Verify seat 3 is now available
      const seatsAfterRes = await request(app)
        .get('/api/seats')
        .set('Origin', origin);
      const seat3After = seatsAfterRes.body.seats.find((s) => s.number === 3);
      expect(seat3After.status).toBe('available');
    });
  });

  // ---------------------------------------------------------
  // 3. Admin: GET /api/admin/seats & PUT /api/admin/seats/:number
  // ---------------------------------------------------------
  describe('GET & PUT /api/admin/seats', () => {
    it('retrieves all 21 seats with administrative statuses', async () => {
      mockAuthAs('admin');

      const res = await request(app)
        .get('/api/admin/seats')
        .set('Origin', origin)
        .set('Authorization', 'Bearer admin-cutover-token');

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('seats');
      expect(res.body.seats).toHaveLength(21);
      expect(res.body.seats[0]).toHaveProperty('number', 1);
      expect(res.body.seats[0]).toHaveProperty('enabled');
      expect(res.body.seats[0]).toHaveProperty('status');
    });

    it('toggles seat enabled state in Firestore', async () => {
      mockAuthAs('admin');

      // Disable seat 5
      const disableRes = await request(app)
        .put('/api/admin/seats/5')
        .set('Origin', origin)
        .set('Authorization', 'Bearer admin-cutover-token')
        .send({ enabled: false });

      expect(disableRes.status).toBe(200);
      expect(disableRes.body.seat.number).toBe(5);
      expect(disableRes.body.seat.enabled).toBe(false);

      // Re-enable seat 5
      const enableRes = await request(app)
        .put('/api/admin/seats/5')
        .set('Origin', origin)
        .set('Authorization', 'Bearer admin-cutover-token')
        .send({ enabled: true });

      expect(enableRes.status).toBe(200);
      expect(enableRes.body.seat.number).toBe(5);
      expect(enableRes.body.seat.enabled).toBe(true);
    });
  });

  // ---------------------------------------------------------
  // 4. Admin: GET /api/admin/trips & PUT /api/admin/trips/:id
  // ---------------------------------------------------------
  describe('GET & PUT /api/admin/trips', () => {
    it('retrieves trips from Firestore', async () => {
      mockAuthAs('admin');

      const res = await request(app)
        .get('/api/admin/trips')
        .set('Origin', origin)
        .set('Authorization', 'Bearer admin-cutover-token');

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('trips');
      expect(Array.isArray(res.body.trips)).toBe(true);
      expect(res.body.trips.length).toBeGreaterThanOrEqual(1);
      expect(res.body.trips[0].id).toBe(CANONICAL_TRIP_ID);
    });

    it('updates trip in Firestore', async () => {
      mockAuthAs('admin');

      const updateRes = await request(app)
        .put(`/api/admin/trips/${CANONICAL_TRIP_ID}`)
        .set('Origin', origin)
        .set('Authorization', 'Bearer admin-cutover-token')
        .send({
          bookingOpen: true,
          announcement: 'Updated test announcement'
        });

      expect(updateRes.status).toBe(200);
      expect(updateRes.body).toHaveProperty('trip');
      expect(updateRes.body.trip.id).toBe(CANONICAL_TRIP_ID);
      expect(updateRes.body.trip.announcement).toBe('Updated test announcement');
      expect(updateRes.body.trip.bookingOpen).toBe(true);
    });
  });

  // ---------------------------------------------------------
  // 5. Admin: GET /api/admin/settings & PUT /api/admin/settings
  // ---------------------------------------------------------
  describe('GET & PUT /api/admin/settings', () => {
    it('retrieves admin settings from Firestore', async () => {
      mockAuthAs('admin');

      const res = await request(app)
        .get('/api/admin/settings')
        .set('Origin', origin)
        .set('Authorization', 'Bearer admin-cutover-token');

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('settings');
      expect(res.body).toHaveProperty('capabilities');
      expect(res.body.settings.companyName).toBe('MK JOURNEYS Cutover Test');
    });

    it('updates admin settings in Firestore', async () => {
      mockAuthAs('admin');

      const updateRes = await request(app)
        .put('/api/admin/settings')
        .set('Origin', origin)
        .set('Authorization', 'Bearer admin-cutover-token')
        .send({
          companyName: 'MK JOURNEYS Production Ready',
          websiteName: 'MK JOURNEYS',
          contactEmail: 'contact@mkjourneys.com',
          contactPhone: '+919876543210',
          whatsappPhone: '+919876543210',
          logoDataUrl: '',
          maintenanceMode: false,
          bookingsEnabled: true,
          announcementMessage: 'Official season opening',
          maxPassengersPerBooking: 4,
          seatLockMinutes: 5,
          allowCancellationRequests: true,
          cancellationPolicy: 'Standard cancellation policy applies.',
          ticketFooter: 'Have a pleasant trip!'
        });

      expect(updateRes.status).toBe(200);
      expect(updateRes.body.saved).toBe(true);
      expect(updateRes.body.settings.companyName).toBe('MK JOURNEYS Production Ready');
      expect(updateRes.body.settings.announcementMessage).toBe('Official season opening');

      // Verify that GET /api/admin/settings now reflects the updated settings
      const getRes = await request(app)
        .get('/api/admin/settings')
        .set('Origin', origin)
        .set('Authorization', 'Bearer admin-cutover-token');

      expect(getRes.status).toBe(200);
      expect(getRes.body.settings.companyName).toBe('MK JOURNEYS Production Ready');
      expect(getRes.body.settings.announcementMessage).toBe('Official season opening');
    });
  });
});
