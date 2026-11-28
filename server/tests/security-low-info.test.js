import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { auth, firestore } from '../src/firebase.js';
import { createVerifyAdminTokenMiddleware, verifyCustomerToken } from '../src/authMiddleware.js';
import { isDisposableEmail } from '../src/utils.js';
import { mapFirebaseError, registerWithEmail } from '../../src/services/firebase.js';

describe('Prompt 4 Security Hardening: Low & Informational Fixes (#6–#10)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // Finding #6: Signup email enumeration
  // -------------------------------------------------------------------------
  describe('Finding #6: Non-enumerating authentication error mapping', () => {
    it('maps auth/email-already-in-use to a generic non-enumerating message', () => {
      const msg = mapFirebaseError({ code: 'auth/email-already-in-use' });
      expect(msg).toBeTruthy();
      expect(msg.toLowerCase()).not.toContain('already exists');
      expect(msg.toLowerCase()).not.toContain('already in use');
      expect(msg).toContain('Unable to complete registration');
    });

    it('preserves generic login errors and helpful client validation messages', () => {
      expect(mapFirebaseError({ code: 'auth/invalid-credential' })).toBe('The email address or password you entered is incorrect.');
      expect(mapFirebaseError({ code: 'auth/user-not-found' })).toBe('The email address or password you entered is incorrect.');
      expect(mapFirebaseError({ code: 'auth/wrong-password' })).toBe('The email address or password you entered is incorrect.');
      expect(mapFirebaseError({ code: 'auth/weak-password' })).toBe('Password should be at least 12 characters long.');
      expect(mapFirebaseError({ code: 'auth/invalid-email' })).toBe('Please enter a valid email address.');
      expect(mapFirebaseError({ code: 'auth/popup-closed-by-user' })).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // Finding #7: Disposable email and automated abuse controls
  // -------------------------------------------------------------------------
  describe('Finding #7: Disposable email blocking and public endpoint rate limiting', () => {
    it('flags dedicated disposable domains and subdomains while permitting legitimate domains', () => {
      expect(isDisposableEmail('spam@mailinator.com')).toBe(true);
      expect(isDisposableEmail('USER@SUB.MAILINATOR.COM')).toBe(true);
      expect(isDisposableEmail('throwaway@10minutemail.com')).toBe(true);
      expect(isDisposableEmail('bot@guerrillamail.com')).toBe(true);
      expect(isDisposableEmail('temp@yopmail.com')).toBe(true);
      expect(isDisposableEmail('alias@temp-mail.org')).toBe(true);

      // Legitimate providers and custom domains must remain permitted
      expect(isDisposableEmail('passenger@gmail.com')).toBe(false);
      expect(isDisposableEmail('passenger@outlook.com')).toBe(false);
      expect(isDisposableEmail('passenger@yahoo.com')).toBe(false);
      expect(isDisposableEmail('passenger@icloud.com')).toBe(false);
      expect(isDisposableEmail('passenger@proton.me')).toBe(false);
      expect(isDisposableEmail('admin@mkjourneys.com')).toBe(false);
      expect(isDisposableEmail('staff@company.co.in')).toBe(false);
    });

    it('blocks disposable email domains client-side in registerWithEmail before calling Firebase Auth', async () => {
      await expect(
        registerWithEmail('burner@mailinator.com', 'StrongPassword123!')
      ).rejects.toThrow(/Disposable email domains are not permitted/i);
    });

    it('blocks verified customer tokens carrying disposable email domains server-side (HTTP 403)', async () => {
      vi.spyOn(auth, 'verifyIdToken').mockResolvedValue({
        uid: 'cust-disposable-1',
        email: 'abuse@yopmail.com',
        name: 'Disposable User',
        email_verified: true
      });

      const req = { headers: { authorization: 'Bearer valid.customer.token' } };
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn()
      };
      const next = vi.fn();

      await verifyCustomerToken(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ message: 'Please use a permanent email address to complete this action.' });
      expect(next).not.toHaveBeenCalled();
    });

    it('permits legitimate Gmail customer tokens in verifyCustomerToken', async () => {
      vi.spyOn(auth, 'verifyIdToken').mockResolvedValue({
        uid: 'cust-gmail-1',
        email: 'traveller@gmail.com',
        name: 'Real Customer',
        email_verified: true
      });

      const req = { headers: { authorization: 'Bearer valid.gmail.token' } };
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn()
      };
      const next = vi.fn();

      await verifyCustomerToken(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(req.customer).toEqual({
        uid: 'cust-gmail-1',
        email: 'traveller@gmail.com',
        name: 'Real Customer',
        emailVerified: true
      });
    });

    it('advertises RateLimit headers on ticket preview requests and enforces 429 on public verify bursts', async () => {
      // Keep zero live DB traffic by mocking firestore collections
      vi.spyOn(firestore, 'collection').mockImplementation(() => ({
        doc: () => ({
          get: async () => ({ exists: false })
        })
      }));

      const previewRes = await request(app).get('/api/tickets/MK-NONEXISTENT/preview');
      expect(previewRes.status).toBe(401);
      expect(previewRes.headers['ratelimit']).toBeTruthy();

      const firstVerify = await request(app).get('/api/tickets/verify/nonexistent-rate-token');
      expect(firstVerify.status).toBe(404);
      expect(firstVerify.headers['ratelimit']).toBeTruthy();

      // Exhaust the remaining per-minute quota (60/min) on /api/tickets/verify/:token
      let throttledResponse = null;
      for (let i = 0; i < 65; i += 1) {
        const res = await request(app).get('/api/tickets/verify/nonexistent-rate-token');
        if (res.status === 429) {
          throttledResponse = res;
          break;
        }
      }
      expect(throttledResponse).not.toBeNull();
      expect(throttledResponse.status).toBe(429);
      expect(throttledResponse.body).toEqual({
        message: 'Too many verification requests. Please wait a minute and try again.'
      });
    });
  });

  // -------------------------------------------------------------------------
  // Finding #8: Verbose backend error responses
  // -------------------------------------------------------------------------
  describe('Finding #8: Global API error handler sanitization', () => {
    it('normalizes malformed JSON SyntaxError payloads without leaking parser internals', async () => {
      const response = await request(app)
        .post('/api/bookings')
        .set('Origin', 'http://localhost:5173')
        .set('Content-Type', 'application/json')
        .send('{"brokenJson": ');

      expect(response.status).toBe(400);
      expect(response.body).toEqual({ message: 'Invalid JSON request body.' });
      expect(response.body.message).not.toMatch(/SyntaxError|Unexpected token/i);
    });

    it('normalizes oversized payloads with HTTP 413 without exposing body-parser limits', async () => {
      const oversizedBody = JSON.stringify({ notes: 'A'.repeat(40 * 1024) });
      const response = await request(app)
        .post('/api/bookings')
        .set('Origin', 'http://localhost:5173')
        .set('Content-Type', 'application/json')
        .send(oversizedBody);

      expect(response.status).toBe(413);
      expect(response.body).toEqual({ message: 'Request payload is too large.' });
    });

    it('sanitizes unexpected 500 internal errors while logging safe metadata server-side', async () => {
      vi.spyOn(auth, 'verifyIdToken').mockResolvedValue({
        uid: 'admin-crash-uid',
        email: 'admin@mkjourneys.com',
        admin: true,
        role: 'ADMIN',
        email_verified: true
      });
      vi.spyOn(firestore, 'collection').mockImplementation(() => {
        const leakError = new Error('INTERNAL firestore /projects/mk-journeys-5cf75 secret=abc123');
        leakError.status = 500;
        leakError.code = 'INTERNAL_ERR';
        throw leakError;
      });
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const response = await request(app)
        .get('/api/admin/dashboard')
        .set('Authorization', 'Bearer crash.admin.token');

      expect(response.status).toBe(500);
      expect(response.body).toEqual({ message: 'The service could not complete this request.' });
      expect(JSON.stringify(response.body)).not.toContain('secret=abc123');
      expect(JSON.stringify(response.body)).not.toContain('mk-journeys-5cf75');
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        'Unhandled API error.',
        expect.objectContaining({
          name: 'Error',
          code: 'INTERNAL_ERR',
          method: 'GET',
          route: '/api/admin/dashboard'
        })
      );
    });

    it('preserves explicit safe 4xx HttpError messages (e.g. origin/media validation)', async () => {
      const badOriginRes = await request(app)
        .post('/api/bookings')
        .set('Origin', 'https://evil.example.test')
        .set('Content-Type', 'application/json')
        .send({});
      expect(badOriginRes.status).toBe(403);
      expect(badOriginRes.body).toEqual({ message: 'Request origin is not allowed.' });
    });
  });

  // -------------------------------------------------------------------------
  // Finding #10: Admin authentication error normalization
  // -------------------------------------------------------------------------
  describe('Finding #10: Admin authentication and profile error normalization', () => {
    it('returns identical normalized HTTP 401 payloads across expired, revoked, invalid, and missing-uid tokens while logging diagnostics', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const cases = [
        { impl: vi.fn().mockRejectedValue({ code: 'auth/id-token-expired' }), reason: 'token-expired' },
        { impl: vi.fn().mockRejectedValue({ code: 'auth/id-token-revoked' }), reason: 'token-revoked' },
        { impl: vi.fn().mockRejectedValue({ code: 'auth/argument-error' }), reason: 'invalid-token' },
        { impl: vi.fn().mockResolvedValue({ email: 'missing@mkjourneys.com' }), reason: 'missing-uid' }
      ];

      for (const testCase of cases) {
        const middleware = createVerifyAdminTokenMiddleware({ verifyIdToken: testCase.impl });
        const req = { headers: { authorization: 'Bearer sensitive.jwt.value' } };
        const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
        const next = vi.fn();

        await middleware(req, res, next);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(res.json).toHaveBeenCalledWith({ message: 'Sign in is required.' });
        expect(next).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith('Admin authentication rejected.', { reason: testCase.reason });
      }
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('sensitive.jwt.value');
    });

    it('returns identical normalized HTTP 403 payloads across customer, unverified, missing-profile, and inactive-admin tokens', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const cases = [
        {
          claims: { uid: 'u1', email: 'c@example.com', email_verified: true },
          docExists: true,
          docData: { active: true },
          reason: 'missing-admin-claims'
        },
        {
          claims: { uid: 'u2', email: 'a@mkjourneys.com', admin: true, role: 'ADMIN', email_verified: false },
          docExists: true,
          docData: { active: true },
          reason: 'email-unverified'
        },
        {
          claims: { uid: 'u3', email: 'a@mkjourneys.com', admin: true, role: 'ADMIN', email_verified: true },
          docExists: false,
          docData: undefined,
          reason: 'missing-admin-profile'
        },
        {
          claims: { uid: 'u4', email: 'a@mkjourneys.com', admin: true, role: 'ADMIN', email_verified: true },
          docExists: true,
          docData: { active: false },
          reason: 'inactive-admin'
        }
      ];

      for (const testCase of cases) {
        const mockAuth = { verifyIdToken: vi.fn().mockResolvedValue(testCase.claims) };
        const mockFirestore = {
          collection: vi.fn().mockReturnValue({
            doc: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({
                exists: testCase.docExists,
                data: () => testCase.docData
              })
            })
          })
        };
        const middleware = createVerifyAdminTokenMiddleware(mockAuth, mockFirestore);
        const req = { headers: { authorization: 'Bearer test.admin.jwt' } };
        const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
        const next = vi.fn();

        await middleware(req, res, next);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({ message: 'Administrator access is not permitted.' });
        expect(next).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith('Admin authorization rejected.', { reason: testCase.reason });
      }
    });

    it('normalizes missing admin profile on GET /api/profile with HTTP 403', async () => {
      vi.spyOn(auth, 'verifyIdToken').mockResolvedValue({
        uid: 'missing-profile-uid',
        email: 'missing@mkjourneys.com',
        admin: true,
        role: 'ADMIN',
        email_verified: true
      });
      vi.spyOn(firestore, 'collection').mockReturnValue({
        doc: () => ({
          get: async () => ({ exists: false })
        })
      });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const response = await request(app)
        .get('/api/profile')
        .set('Authorization', 'Bearer valid.missing.admin');

      expect(response.status).toBe(403);
      expect(response.body).toEqual({ message: 'Administrator access is not permitted.' });
      expect(warnSpy).toHaveBeenCalledWith('Admin profile GET rejected.', { reason: 'missing-admin-profile' });
    });
  });
});
