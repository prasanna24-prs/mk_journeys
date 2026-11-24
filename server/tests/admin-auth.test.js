import request from 'supertest';
import { Readable, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { auth, firestore } from '../src/firebase.js';
import * as firestoreService from '../src/firestoreService.js';
import { createVerifyAdminTokenMiddleware, verifyAdminToken } from '../src/authMiddleware.js';
import {
  createAdministratorAccount,
  provisionAdministrator,
  deactivateAdministrator,
  reactivateAdministrator,
  revokeAdministratorTokens,
  promptMaskedPassword,
  validatePasswordStrength,
  AdminProvisioningError
} from '../src/admin-cli.js';

describe('Stage 13C.2: Administrator Authentication Security Hardening', () => {

  // -------------------------------------------------------------------------
  // 1. Password Strength & Interactive Input Validation
  // -------------------------------------------------------------------------
  describe('Password Security & Interactive Masked Input', () => {

    it('validates password strength and rejects passwords under 12 characters', () => {
      expect(() => validatePasswordStrength('Short1!')).toThrowError(AdminProvisioningError);
      expect(() => validatePasswordStrength('')).toThrowError('Administrator password is required.');
      expect(() => validatePasswordStrength(null)).toThrowError('Administrator password is required.');
      expect(validatePasswordStrength('LongSecureAdminPass123!')).toBe('LongSecureAdminPass123!');
    });

    it('interactively prompts and reads masked password without echoing input', async () => {
      const mockInput = new Readable({
        read() {
          this.push('SuperSecretP@ssword123\n');
          this.push(null);
        }
      });
      let outputText = '';
      const mockOutput = new Writable({
        write(chunk, encoding, callback) {
          outputText += chunk.toString();
          callback();
        }
      });

      const password = await promptMaskedPassword('Enter password: ', mockInput, mockOutput);
      expect(password).toBe('SuperSecretP@ssword123');
      expect(outputText).toContain('Enter password: ');
      expect(outputText).not.toContain('SuperSecretP@ssword123');
    });
  });

  // -------------------------------------------------------------------------
  // 2. Fresh Administrator Account Creation & Genuine Email Verification
  // -------------------------------------------------------------------------
  describe('Administrator Account Creation & Email Verification Workflow', () => {

    it('creates fresh administrator account with emailVerified: false and generates email verification link', async () => {
      const createUserMock = vi.fn().mockResolvedValue({
        uid: 'fresh-unverified-uid',
        email: 'newadmin@mkjourneys.com',
        displayName: 'New Admin Candidate',
        phoneNumber: '+919876543210',
        emailVerified: false
      });
      const generateLinkMock = vi.fn().mockResolvedValue('https://mk-journeys-5cf75.firebaseapp.com/__/auth/action?mode=verifyEmail&oobCode=GENUINE_CODE');
      const setCustomClaimsMock = vi.fn().mockResolvedValue();
      const firestoreSetMock = vi.fn().mockResolvedValue();

      const mockAuth = {
        getUserByEmail: vi.fn().mockRejectedValue({ code: 'auth/user-not-found' }),
        createUser: createUserMock,
        generateEmailVerificationLink: generateLinkMock,
        setCustomUserClaims: setCustomClaimsMock
      };

      const mockFirestore = {
        collection: vi.fn().mockReturnValue({
          doc: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({ exists: false }),
            set: firestoreSetMock
          }),
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({ empty: true })
            })
          })
        })
      };

      const result = await createAdministratorAccount({
        email: 'newadmin@mkjourneys.com',
        password: 'ValidSecurePassword123!',
        name: 'New Admin Candidate',
        phone: '+919876543210',
        authClient: mockAuth,
        firestoreClient: mockFirestore
      });

      // Strict assertions: account is created unverified, claims and active profile are NOT granted yet
      expect(createUserMock).toHaveBeenCalledWith({
        email: 'newadmin@mkjourneys.com',
        password: 'ValidSecurePassword123!',
        displayName: 'New Admin Candidate',
        phoneNumber: '+919876543210',
        emailVerified: false
      });
      expect(generateLinkMock).toHaveBeenCalledWith('newadmin@mkjourneys.com');
      expect(setCustomClaimsMock).not.toHaveBeenCalled();
      expect(firestoreSetMock).not.toHaveBeenCalled();

      expect(result.uid).toBe('fresh-unverified-uid');
      expect(result.emailVerified).toBe(false);
      expect(result.verificationLink).toContain('GENUINE_CODE');
      expect(result.status).toBe('PENDING_VERIFICATION');
    });

    it('rejects account creation if password is shorter than 12 characters', async () => {
      const mockAuth = {
        getUserByEmail: vi.fn().mockRejectedValue({ code: 'auth/user-not-found' })
      };
      const mockFirestore = {
        collection: vi.fn().mockReturnValue({
          doc: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({ exists: false })
          }),
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({ empty: true })
            })
          })
        })
      };

      await expect(
        createAdministratorAccount({
          email: 'shortpass@mkjourneys.com',
          password: 'short',
          authClient: mockAuth,
          firestoreClient: mockFirestore
        })
      ).rejects.toThrow('Administrator password must contain at least 12 characters.');
    });

    it('strictly prevents accidental promotion of an existing customer account', async () => {
      const mockAuth = {
        getUserByEmail: vi.fn().mockResolvedValue({
          uid: 'existing-cust-uid',
          email: 'customer@mkjourneys.com',
          emailVerified: true
        })
      };

      const mockFirestore = {
        collection: vi.fn().mockReturnValue({
          doc: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({ exists: true }) // Customer doc exists!
          }),
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({ empty: false })
            })
          })
        })
      };

      await expect(
        createAdministratorAccount({
          email: 'customer@mkjourneys.com',
          password: 'ValidSecurePassword123!',
          authClient: mockAuth,
          firestoreClient: mockFirestore
        })
      ).rejects.toThrow('existing customer account');
    });

    it('refuses to provision administrator privileges if account email is not verified', async () => {
      const mockAuth = {
        getUserByEmail: vi.fn().mockResolvedValue({
          uid: 'unverified-uid',
          email: 'unverified@mkjourneys.com',
          emailVerified: false // Unverified!
        }),
        setCustomUserClaims: vi.fn()
      };
      const mockFirestore = {
        collection: vi.fn().mockReturnValue({
          doc: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({ exists: false })
          }),
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({ empty: true })
            })
          })
        })
      };

      await expect(
        provisionAdministrator({
          email: 'unverified@mkjourneys.com',
          authClient: mockAuth,
          firestoreClient: mockFirestore
        })
      ).rejects.toThrow('does not have a verified email');
      expect(mockAuth.setCustomUserClaims).not.toHaveBeenCalled();
    });

    it('provisions administrator privileges when account email is verified', async () => {
      const setCustomClaimsMock = vi.fn().mockResolvedValue();
      const firestoreSetMock = vi.fn().mockResolvedValue();

      const mockAuth = {
        getUserByEmail: vi.fn().mockResolvedValue({
          uid: 'verified-admin-uid',
          email: 'verified@mkjourneys.com',
          displayName: 'Verified Admin',
          phoneNumber: '+919988776655',
          emailVerified: true,
          customClaims: {}
        }),
        setCustomUserClaims: setCustomClaimsMock
      };

      const mockFirestore = {
        collection: vi.fn().mockReturnValue({
          doc: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({ exists: false }),
            set: firestoreSetMock
          }),
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              get: vi.fn().mockResolvedValue({ empty: true })
            })
          })
        })
      };

      const result = await provisionAdministrator({
        email: 'verified@mkjourneys.com',
        authClient: mockAuth,
        firestoreClient: mockFirestore
      });

      expect(setCustomClaimsMock).toHaveBeenCalledWith('verified-admin-uid', {
        admin: true,
        role: 'ADMIN'
      });
      expect(firestoreSetMock).toHaveBeenCalledWith(
        expect.objectContaining({
          uid: 'verified-admin-uid',
          email: 'verified@mkjourneys.com',
          role: 'ADMIN',
          active: true
        }),
        { merge: true }
      );
      expect(result.active).toBe(true);
      expect(result.role).toBe('ADMIN');
    });

    it('deactivates an administrator profile and revokes refresh tokens', async () => {
      const revokeTokensMock = vi.fn().mockResolvedValue();
      const firestoreSetMock = vi.fn().mockResolvedValue();

      const mockAuth = {
        getUserByEmail: vi.fn().mockResolvedValue({
          uid: 'admin-deactivate-uid',
          email: 'admin.leave@mkjourneys.com'
        }),
        revokeRefreshTokens: revokeTokensMock
      };

      const mockFirestore = {
        collection: vi.fn().mockReturnValue({
          doc: vi.fn().mockReturnValue({
            set: firestoreSetMock
          })
        })
      };

      const result = await deactivateAdministrator({
        email: 'admin.leave@mkjourneys.com',
        authClient: mockAuth,
        firestoreClient: mockFirestore
      });

      expect(firestoreSetMock).toHaveBeenCalledWith(
        expect.objectContaining({ active: false }),
        { merge: true }
      );
      expect(revokeTokensMock).toHaveBeenCalledWith('admin-deactivate-uid');
      expect(result.active).toBe(false);
      expect(result.tokensRevoked).toBe(true);
    });

    it('reactivates an administrator profile in Firestore', async () => {
      const firestoreSetMock = vi.fn().mockResolvedValue();
      const mockAuth = {
        getUserByEmail: vi.fn().mockResolvedValue({
          uid: 'admin-reactivate-uid',
          email: 'admin.return@mkjourneys.com'
        })
      };
      const mockFirestore = {
        collection: vi.fn().mockReturnValue({
          doc: vi.fn().mockReturnValue({
            set: firestoreSetMock
          })
        })
      };

      const result = await reactivateAdministrator({
        email: 'admin.return@mkjourneys.com',
        authClient: mockAuth,
        firestoreClient: mockFirestore
      });

      expect(firestoreSetMock).toHaveBeenCalledWith(
        expect.objectContaining({ active: true }),
        { merge: true }
      );
      expect(result.active).toBe(true);
    });

    it('revokes administrator active refresh tokens on demand', async () => {
      const revokeTokensMock = vi.fn().mockResolvedValue();
      const mockAuth = {
        getUserByEmail: vi.fn().mockResolvedValue({
          uid: 'admin-revoke-uid',
          email: 'admin.revoke@mkjourneys.com'
        }),
        revokeRefreshTokens: revokeTokensMock
      };

      const result = await revokeAdministratorTokens({
        email: 'admin.revoke@mkjourneys.com',
        authClient: mockAuth
      });

      expect(revokeTokensMock).toHaveBeenCalledWith('admin-revoke-uid');
      expect(result.tokensRevoked).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Token Revocation & Middleware Gates
  // -------------------------------------------------------------------------
  describe('Administrator Token Verification & Revocation Gates', () => {

    it('rejects requests missing an Authorization header (HTTP 401)', async () => {
      const middleware = createVerifyAdminTokenMiddleware();
      const req = { headers: {} };
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn()
      };
      const next = vi.fn();

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({ message: 'Sign in is required.' });
      expect(next).not.toHaveBeenCalled();
    });

    it('rejects requests with malformed Authorization header (HTTP 401)', async () => {
      const middleware = createVerifyAdminTokenMiddleware();
      const cases = [
        { authorization: 'Basic dXNlcjpwYXNz' },
        { authorization: 'Bearer' },
        { authorization: 'Token abcdef123456' },
        { authorization: '' }
      ];

      for (const headers of cases) {
        const req = { headers };
        const res = {
          status: vi.fn().mockReturnThis(),
          json: vi.fn()
        };
        const next = vi.fn();

        await middleware(req, res, next);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(res.json).toHaveBeenCalledWith({ message: 'Sign in is required.' });
        expect(next).not.toHaveBeenCalled();
      }
    });

    it('rejects expired administrator tokens (HTTP 401 token-expired)', async () => {
      const mockAuth = {
        verifyIdToken: vi.fn().mockRejectedValue({ code: 'auth/id-token-expired' })
      };
      const middleware = createVerifyAdminTokenMiddleware(mockAuth);

      const req = { headers: { authorization: 'Bearer expired.token.jwt' } };
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn()
      };
      const next = vi.fn();

      await middleware(req, res, next);

      expect(mockAuth.verifyIdToken).toHaveBeenCalledWith('expired.token.jwt', true);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Your session has expired. Please sign in again.',
        code: 'token-expired'
      });
      expect(next).not.toHaveBeenCalled();
    });

    it('rejects revoked administrator tokens immediately (HTTP 401 token-revoked)', async () => {
      const mockAuth = {
        verifyIdToken: vi.fn().mockRejectedValue({ code: 'auth/id-token-revoked' })
      };
      const middleware = createVerifyAdminTokenMiddleware(mockAuth);

      const req = { headers: { authorization: 'Bearer revoked.token.jwt' } };
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn()
      };
      const next = vi.fn();

      await middleware(req, res, next);

      expect(mockAuth.verifyIdToken).toHaveBeenCalledWith('revoked.token.jwt', true);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Your session has been revoked. Please sign in again.',
        code: 'token-revoked'
      });
      expect(next).not.toHaveBeenCalled();
    });

    it('rejects valid customer tokens without administrator claims (HTTP 403)', async () => {
      const mockAuth = {
        verifyIdToken: vi.fn().mockResolvedValue({
          uid: 'customer-user-123',
          email: 'customer@example.com',
          name: 'Jane Customer',
          email_verified: true
        })
      };
      const middleware = createVerifyAdminTokenMiddleware(mockAuth);

      const req = { headers: { authorization: 'Bearer valid.customer.token' } };
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn()
      };
      const next = vi.fn();

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ message: 'Administrator access is required.' });
      expect(next).not.toHaveBeenCalled();
    });

    it('rejects tokens with unverified administrator email accounts (HTTP 403)', async () => {
      const mockAuth = {
        verifyIdToken: vi.fn().mockResolvedValue({
          uid: 'admin-unverified-123',
          email: 'admin@example.com',
          admin: true,
          role: 'ADMIN',
          email_verified: false
        })
      };
      const middleware = createVerifyAdminTokenMiddleware(mockAuth);

      const req = { headers: { authorization: 'Bearer admin.token.unverified' } };
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn()
      };
      const next = vi.fn();

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Email verification is required before administrator operations are permitted.',
        verificationRequired: true
      });
      expect(next).not.toHaveBeenCalled();
    });

    it('rejects administrator tokens if Firestore admin profile is missing (HTTP 403)', async () => {
      const mockAuth = {
        verifyIdToken: vi.fn().mockResolvedValue({
          uid: 'admin-missing-profile',
          email: 'admin@mkjourneys.com',
          admin: true,
          role: 'ADMIN',
          email_verified: true
        })
      };
      const mockFirestore = {
        collection: vi.fn().mockReturnValue({
          doc: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({ exists: false })
          })
        })
      };
      const middleware = createVerifyAdminTokenMiddleware(mockAuth, mockFirestore);

      const req = { headers: { authorization: 'Bearer valid.admin.token' } };
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn()
      };
      const next = vi.fn();

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ message: 'Administrator profile does not exist.' });
      expect(next).not.toHaveBeenCalled();
    });

    it('rejects inactive administrator accounts in Firestore (HTTP 403)', async () => {
      const mockAuth = {
        verifyIdToken: vi.fn().mockResolvedValue({
          uid: 'admin-inactive',
          email: 'inactive@mkjourneys.com',
          admin: true,
          role: 'ADMIN',
          email_verified: true
        })
      };
      const mockFirestore = {
        collection: vi.fn().mockReturnValue({
          doc: vi.fn().mockReturnValue({
            get: vi.fn().mockResolvedValue({
              exists: true,
              data: () => ({ active: false, role: 'ADMIN', name: 'Inactive Admin' })
            })
          })
        })
      };
      const middleware = createVerifyAdminTokenMiddleware(mockAuth, mockFirestore);

      const req = { headers: { authorization: 'Bearer valid.admin.token' } };
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn()
      };
      const next = vi.fn();

      await middleware(req, res, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({ message: 'Administrator account is deactivated or inactive.' });
      expect(next).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 4. Administrator Profile Protection & Inactive Admin Rejection
  // -------------------------------------------------------------------------
  describe('Profile Isolation & Inactive Administrator Protection', () => {

    it('rejects inactive administrator on GET /api/profile with HTTP 403', async () => {
      const originalVerify = auth.verifyIdToken;
      auth.verifyIdToken = async () => ({
        uid: 'inactive-admin-uid-99',
        email: 'inactive.admin@mkjourneys.com',
        admin: true,
        role: 'ADMIN',
        email_verified: true
      });

      const docRef = firestore.collection('admins').doc('inactive-admin-uid-99');
      await docRef.set({
        uid: 'inactive-admin-uid-99',
        email: 'inactive.admin@mkjourneys.com',
        role: 'ADMIN',
        active: false // Inactive!
      });

      try {
        const response = await request(app)
          .get('/api/profile')
          .set('Authorization', 'Bearer inactive-admin-token');

        expect(response.status).toBe(403);
        expect(response.body.message).toMatch(/deactivated or inactive/);
      } finally {
        auth.verifyIdToken = originalVerify;
      }
    });

    it('rejects inactive administrator on PUT /api/profile with HTTP 403', async () => {
      const originalVerify = auth.verifyIdToken;
      auth.verifyIdToken = async () => ({
        uid: 'inactive-admin-uid-99',
        email: 'inactive.admin@mkjourneys.com',
        admin: true,
        role: 'ADMIN',
        email_verified: true
      });

      try {
        const response = await request(app)
          .put('/api/profile')
          .set('Origin', 'http://localhost:5173')
          .set('Authorization', 'Bearer inactive-admin-token')
          .send({ name: 'Tampered Name', phone: '+919999999999' });

        expect(response.status).toBe(403);
        expect(response.body.message).toMatch(/deactivated or inactive/);
      } finally {
        auth.verifyIdToken = originalVerify;
      }
    });

    it('allows active verified administrator to retrieve profile from admins collection', async () => {
      const originalVerify = auth.verifyIdToken;
      auth.verifyIdToken = async () => ({
        uid: 'active-admin-uid-88',
        email: 'active.admin@mkjourneys.com',
        admin: true,
        role: 'ADMIN',
        email_verified: true
      });

      const docRef = firestore.collection('admins').doc('active-admin-uid-88');
      await docRef.set({
        uid: 'active-admin-uid-88',
        email: 'active.admin@mkjourneys.com',
        name: 'Active Administrator',
        phone: '+919876500000',
        role: 'ADMIN',
        active: true
      }, { merge: true });

      try {
        const response = await request(app)
          .get('/api/profile')
          .set('Authorization', 'Bearer active-admin-token');

        expect(response.status).toBe(200);
        expect(response.body.profile).toEqual({
          id: 'active-admin-uid-88',
          name: 'Active Administrator',
          email: 'active.admin@mkjourneys.com',
          phone: '+919876500000'
        });
      } finally {
        auth.verifyIdToken = originalVerify;
      }
    });
  });

  // -------------------------------------------------------------------------
  // 5. Backend Cutover & Express HTTP Integration
  // -------------------------------------------------------------------------
  describe('Backend Administrator HTTP Cutover & Decommissioning', () => {

    it('confirms legacy POST /api/admin/auth/login is decommissioned (HTTP 410)', async () => {
      const response = await request(app)
        .post('/api/admin/auth/login')
        .set('Origin', 'http://localhost:5173')
        .send({ email: 'admin@mkjourneys.com', password: 'AnyPassword123' });

      expect(response.status).toBe(410);
      expect(response.body.message).toMatch(/PostgreSQL administrator authentication has been decommissioned/);
    });

    it('allows a verified Firebase administrator with Bearer token to access GET /api/admin/auth/me', async () => {
      const originalVerify = auth.verifyIdToken;
      auth.verifyIdToken = async () => ({
        uid: 'live-admin-uid-1',
        email: 'liveadmin@mkjourneys.com',
        name: 'MK Journeys Admin',
        admin: true,
        role: 'ADMIN',
        email_verified: true
      });

      const docRef = firestore.collection('admins').doc('live-admin-uid-1');
      await docRef.set({
        uid: 'live-admin-uid-1',
        email: 'liveadmin@mkjourneys.com',
        name: 'MK Journeys Admin',
        role: 'ADMIN',
        active: true,
        createdAt: new Date(),
        updatedAt: new Date()
      }, { merge: true });

      try {
        const response = await request(app)
          .get('/api/admin/auth/me')
          .set('Origin', 'http://localhost:5173')
          .set('Authorization', 'Bearer live-admin-token');

        expect(response.status).toBe(200);
        expect(response.body.admin).toEqual({
          id: 'live-admin-uid-1',
          uid: 'live-admin-uid-1',
          name: 'MK Journeys Admin',
          email: 'liveadmin@mkjourneys.com',
          role: 'ADMIN',
          emailVerified: true
        });
      } finally {
        auth.verifyIdToken = originalVerify;
      }
    });

    it('allows a verified Firebase administrator with Bearer token to access GET /api/admin/dashboard', async () => {
      const originalVerify = auth.verifyIdToken;
      auth.verifyIdToken = async () => ({
        uid: 'live-admin-uid-1',
        email: 'liveadmin@mkjourneys.com',
        name: 'MK Journeys Admin',
        admin: true,
        role: 'ADMIN',
        email_verified: true
      });

      try {
        const response = await request(app)
          .get('/api/admin/dashboard')
          .set('Origin', 'http://localhost:5173')
          .set('Authorization', 'Bearer live-admin-token');

        expect(response.status).toBe(200);
        expect(response.body).toHaveProperty('dashboard');
        expect(response.body.dashboard).toHaveProperty('totalBookings');
        expect(response.body.dashboard).toHaveProperty('availableSeats');
      } finally {
        auth.verifyIdToken = originalVerify;
      }
    });

    it('allows a verified Firebase administrator to retrieve security profile from Firestore at GET /api/admin/security', async () => {
      const originalVerify = auth.verifyIdToken;
      auth.verifyIdToken = async () => ({
        uid: 'live-admin-uid-1',
        email: 'liveadmin@mkjourneys.com',
        name: 'MK Journeys Admin',
        admin: true,
        role: 'ADMIN',
        email_verified: true
      });

      try {
        const response = await request(app)
          .get('/api/admin/security')
          .set('Origin', 'http://localhost:5173')
          .set('Authorization', 'Bearer live-admin-token');

        expect(response.status).toBe(200);
        expect(response.body.profile).toMatchObject({
          id: 'live-admin-uid-1',
          name: 'MK Journeys Admin',
          email: 'liveadmin@mkjourneys.com'
        });
        expect(response.body.sessions).toHaveLength(1);
      } finally {
        auth.verifyIdToken = originalVerify;
      }
    });

    it('rejects unauthenticated requests to GET /api/admin/dashboard without Bearer token (HTTP 401)', async () => {
      const response = await request(app).get('/api/admin/dashboard');
      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({ message: 'Sign in is required.' });
    });

    it('rejects customer Bearer tokens from GET /api/admin/dashboard (HTTP 403)', async () => {
      const originalVerify = auth.verifyIdToken;
      auth.verifyIdToken = async () => ({
        uid: 'customer-uid-999',
        email: 'customer@mktest.com',
        email_verified: true
      });

      try {
        const response = await request(app)
          .get('/api/admin/dashboard')
          .set('Authorization', 'Bearer customer-token');

        expect(response.status).toBe(403);
        expect(response.body).toMatchObject({ message: 'Administrator access is required.' });
      } finally {
        auth.verifyIdToken = originalVerify;
      }
    });

    it('verifies customer endpoints remain operational for customer tokens and access only customer profile', async () => {
      const originalVerify = auth.verifyIdToken;
      const profileSpy = vi.spyOn(firestoreService, 'getOrCreateCustomerProfile').mockResolvedValue({
        id: 'customer-profile-uid',
        name: 'Customer Profile User',
        email: 'customer.profile@mktest.com',
        phone: '+919876543210'
      });
      auth.verifyIdToken = async () => ({
        uid: 'customer-profile-uid',
        email: 'customer.profile@mktest.com',
        name: 'Customer Profile User',
        email_verified: true
      });

      try {
        const response = await request(app)
          .get('/api/profile')
          .set('Authorization', 'Bearer customer-token');

        expect(response.status).toBe(200);
        expect(response.body.profile).toHaveProperty('id', 'customer-profile-uid');
      } finally {
        profileSpy.mockRestore();
        auth.verifyIdToken = originalVerify;
      }
    });
  });
});
