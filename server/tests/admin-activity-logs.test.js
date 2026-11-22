import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import { auth, firestore } from '../src/firebase.js';
import {
  createAdminActivityLogFirestore,
  getAdminActivityLogsFirestore,
  getPreviousTicketScanFirestore,
  sanitizeLogMetadata
} from '../src/activityLogService.js';

const isEmulatorActive = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
const emulatorDescribe = isEmulatorActive ? describe : describe.skip;

emulatorDescribe('Stage 14C: Administrator Activity Logs (Firestore)', () => {
  const origin = 'http://localhost:5173';
  const adminUid = `admin-audit-${Date.now()}`;
  const adminEmail = 'audit.admin@mkjourneys.com';
  const customerUid = `cust-audit-${Date.now()}`;
  let originalVerifyIdToken = null;

  beforeAll(async () => {
    if (firestore) {
      await firestore.collection('admins').doc(adminUid).set({
        uid: adminUid,
        email: adminEmail,
        name: 'Audit Administrator',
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
    if (isEmulatorActive && firestore) {
      await firestore.collection('admins').doc(adminUid).delete().catch(() => {});
      // Clean up test audit logs
      const snap = await firestore.collection('adminActivityLogs').where('actorId', '==', adminUid).get();
      const batch = firestore.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit().catch(() => {});
    }
  });

  function mockAuthAs(role = 'admin') {
    if (role === 'admin') {
      auth.verifyIdToken = async () => ({
        uid: adminUid,
        email: adminEmail,
        name: 'Audit Administrator',
        admin: true,
        role: 'ADMIN',
        email_verified: true
      });
    } else {
      auth.verifyIdToken = async () => ({
        uid: customerUid,
        email: 'customer-audit@example.com',
        name: 'Audit Customer',
        email_verified: true
      });
    }
  }

  // -------------------------------------------------------------
  // 1. Metadata Sanitization Security Tests
  // -------------------------------------------------------------
  describe('Metadata Sanitization Security', () => {
    it('strips sensitive keys (passwords, tokens, secrets, Aadhaar) from log metadata', () => {
      const sensitiveInput = {
        password: 'SuperSecretPassword123!',
        confirmPassword: 'SuperSecretPassword123!',
        token: 'ey123456789.sample.token',
        secret: 'my-payment-secret',
        aadhaarNumber: '123456789012',
        apiKey: 'AIzaSyExampleKey',
        authorization: 'Bearer token-value',
        cookie: 'sessionId=abc',
        safeReason: 'Customer requested seat change',
        previousStatus: 'PENDING',
        newStatus: 'CONFIRMED',
        seatNumber: 12
      };

      const sanitized = sanitizeLogMetadata(sensitiveInput);

      expect(sanitized).toHaveProperty('safeReason', 'Customer requested seat change');
      expect(sanitized).toHaveProperty('previousStatus', 'PENDING');
      expect(sanitized).toHaveProperty('newStatus', 'CONFIRMED');
      expect(sanitized).toHaveProperty('seatNumber', 12);

      // Sensitive fields must be completely removed
      expect(sanitized).not.toHaveProperty('password');
      expect(sanitized).not.toHaveProperty('confirmPassword');
      expect(sanitized).not.toHaveProperty('token');
      expect(sanitized).not.toHaveProperty('secret');
      expect(sanitized).not.toHaveProperty('aadhaarNumber');
      expect(sanitized).not.toHaveProperty('apiKey');
      expect(sanitized).not.toHaveProperty('authorization');
      expect(sanitized).not.toHaveProperty('cookie');
    });

    it('handles non-object and null metadata safely without throwing', () => {
      expect(sanitizeLogMetadata(null)).toEqual({});
      expect(sanitizeLogMetadata(undefined)).toEqual({});
      expect(sanitizeLogMetadata('string')).toEqual({});
      expect(sanitizeLogMetadata([1, 2, 3])).toEqual({});
    });
  });

  // -------------------------------------------------------------
  // 2. Logging Failure Resilience (Non-blocking)
  // -------------------------------------------------------------
  describe('Logging Failure Resilience', () => {
    it('does not throw or disrupt operations when Firestore write fails', async () => {
      // Mock db instance that throws
      const failingDb = {
        collection: () => {
          throw new Error('Simulated Firestore write failure');
        }
      };

      const result = await createAdminActivityLogFirestore({
        actorId: adminUid,
        actorEmail: adminEmail,
        action: 'TEST_ACTION',
        recordType: 'Booking',
        recordId: 'MK-TEST-FAIL',
        dbInstance: failingDb
      });

      expect(result.created).toBe(false);
      expect(result.id).toBe('');
    });
  });

  // -------------------------------------------------------------
  // 3. Activity Log Creation & Pagination / Filtering in Firestore
  // -------------------------------------------------------------
  describe('Activity Log Creation & Querying', () => {
    it('creates activity logs with server timestamp and verified administrator identity', async () => {
      const res = await createAdminActivityLogFirestore({
        actorId: adminUid,
        actorEmail: adminEmail,
        action: 'SEAT_ENABLED',
        recordType: 'Seat',
        recordId: 'seat-15',
        metadata: { seatNumber: 15, note: 'Regular maintenance completed' },
        correlationId: 'req-corr-123'
      });

      expect(res.created).toBe(true);
      expect(res.id).toBeTruthy();

      // Retrieve via getAdminActivityLogsFirestore
      const logsResult = await getAdminActivityLogsFirestore({
        action: 'SEAT_ENABLED',
        actorId: adminUid
      });

      expect(logsResult.total).toBeGreaterThanOrEqual(1);
      const match = logsResult.logs.find((l) => l.id === res.id);
      expect(match).toBeDefined();
      expect(match.action).toBe('SEAT_ENABLED');
      expect(match.recordType).toBe('Seat');
      expect(match.recordId).toBe('seat-15');
      expect(match.actorId).toBe(adminUid);
      expect(match.actorEmail).toBe(adminEmail);
      expect(match.metadata.seatNumber).toBe(15);
      expect(match.createdAt).toBeInstanceOf(Date);
    });

    it('queries previous ticket scans for ticket verification continuity', async () => {
      const scanRef = `MK-SCAN-${Date.now()}`;
      await createAdminActivityLogFirestore({
        actorId: adminUid,
        actorEmail: adminEmail,
        action: 'TICKET_SCAN_VALID',
        recordType: 'TicketScan',
        recordId: scanRef,
        metadata: { scanType: 'QR' }
      });

      const prevScan = await getPreviousTicketScanFirestore(scanRef);
      expect(prevScan).not.toBeNull();
      expect(prevScan.result).toBe('VALID');
      expect(prevScan.administrator).toBe(adminEmail);
      expect(prevScan.scannedAt).toBeInstanceOf(Date);
    });
  });

  // -------------------------------------------------------------
  // 4. API Endpoints: Authorization & Append-Only Behavior
  // -------------------------------------------------------------
  describe('API Endpoints (GET /api/admin/activity-logs)', () => {
    it('rejects unauthenticated requests with HTTP 401', async () => {
      const res = await request(app)
        .get('/api/admin/activity-logs')
        .set('Origin', origin);

      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ message: 'Sign in is required.' });
    });

    it('rejects customer accounts with HTTP 403', async () => {
      mockAuthAs('customer');

      const res = await request(app)
        .get('/api/admin/activity-logs')
        .set('Origin', origin)
        .set('Authorization', 'Bearer customer-token');

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ message: 'Administrator access is required.' });
    });

    it('allows verified administrator to retrieve paginated activity logs', async () => {
      mockAuthAs('admin');

      const res = await request(app)
        .get('/api/admin/activity-logs?page=1&pageSize=10')
        .set('Origin', origin)
        .set('Authorization', 'Bearer admin-token');

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty('logs');
      expect(res.body).toHaveProperty('page', 1);
      expect(res.body).toHaveProperty('pageSize', 10);
      expect(res.body).toHaveProperty('total');
      expect(Array.isArray(res.body.logs)).toBe(true);
    });

    it('enforces append-only nature: rejects PUT, POST, DELETE on activity logs endpoint', async () => {
      mockAuthAs('admin');

      const [putRes, postRes, delRes] = await Promise.all([
        request(app).put('/api/admin/activity-logs').set('Origin', origin).set('Authorization', 'Bearer admin-token').send({}),
        request(app).post('/api/admin/activity-logs').set('Origin', origin).set('Authorization', 'Bearer admin-token').send({}),
        request(app).delete('/api/admin/activity-logs/some-id').set('Origin', origin).set('Authorization', 'Bearer admin-token')
      ]);

      expect(putRes.status).toBe(404);
      expect(postRes.status).toBe(404);
      expect([404, 405, 415]).toContain(delRes.status);
    });
  });
});
