import { auth, firestore } from './firebase.js';

export class AuthError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
    Object.assign(this, extra);
  }
}

/**
 * Customer Firebase ID Token verification middleware.
 *
 * Enforces:
 * 1. Authorization header format: "Bearer <token>"
 * 2. Token verification via Firebase Admin SDK (auth.verifyIdToken)
 * 3. Token not expired or revoked
 * 4. Email verification enforcement: decodedToken.email_verified === true
 * 5. Attaches req.customer = { uid, email, name, emailVerified }
 *
 * Keeps administrator session authentication (req.auth) completely independent.
 */
export async function verifyCustomerToken(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || typeof authHeader !== 'string') {
      return res.status(401).json({ message: 'Sign in is required.' });
    }

    const [scheme, token] = authHeader.trim().split(/\s+/);
    if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) {
      return res.status(401).json({ message: 'Sign in is required.' });
    }

    if (!auth) {
      return res.status(503).json({ message: 'Authentication service is currently unavailable.' });
    }

    let decodedToken;
    try {
      decodedToken = await auth.verifyIdToken(token);
    } catch (error) {
      const code = error?.code || '';
      if (code === 'auth/id-token-expired') {
        return res.status(401).json({ message: 'Your session has expired. Please sign in again.', code: 'token-expired' });
      }
      return res.status(401).json({ message: 'Invalid authentication credentials. Please sign in again.' });
    }

    if (!decodedToken || !decodedToken.uid) {
      return res.status(401).json({ message: 'Authentication failed. Invalid token claims.' });
    }

    // Email verification check
    if (decodedToken.email_verified !== true) {
      return res.status(403).json({
        message: 'Email verification is required before you can perform this action.',
        verificationRequired: true
      });
    }

    // Prevent administrator accounts from performing customer booking/lock actions
    if (decodedToken.admin === true || decodedToken.role === 'ADMIN') {
      return res.status(403).json({ message: 'Administrator accounts cannot perform customer actions.' });
    }

    // Attach server-controlled customer identity derived exclusively from the verified token
    req.customer = {
      uid: decodedToken.uid,
      email: decodedToken.email || '',
      name: decodedToken.name || '',
      emailVerified: true
    };

    next();
  } catch (error) {
    next(error);
  }
}

/**
 * Optional customer authentication: verifies token if present, but does not block if absent.
 */
export async function optionalCustomerToken(req, _res, next) {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || typeof authHeader !== 'string') {
      return next();
    }

    const [scheme, token] = authHeader.trim().split(/\s+/);
    if (scheme && scheme.toLowerCase() === 'bearer' && token && auth) {
      try {
        const decodedToken = await auth.verifyIdToken(token);
        if (decodedToken && decodedToken.uid) {
          req.customer = {
            uid: decodedToken.uid,
            email: decodedToken.email || '',
            name: decodedToken.name || '',
            emailVerified: Boolean(decodedToken.email_verified)
          };
        }
      } catch {
        // Continue unauthenticated
      }
    }
    next();
  } catch {
    next();
  }
}

/**
 * Factory for administrator ID token verification middleware.
 * Supports dependency injection for testing.
 *
 * Enforces:
 * 1. Authorization header format: "Bearer <token>"
 * 2. Token verification via Firebase Admin SDK (auth.verifyIdToken)
 * 3. Token not expired or revoked
 * 4. Administrator custom claim: decodedToken.admin === true
 * 5. Administrator role claim: decodedToken.role === 'ADMIN'
 * 6. Email verification enforcement: decodedToken.email_verified === true
 * 7. Firestore profile verification: document exists in `admins/{uid}`
 * 8. Administrator active status: adminData.active === true
 * 9. Attaches req.admin = { uid, email, name, role: 'ADMIN', active: true }
 *
 * @param {import('firebase-admin/auth').Auth} [customAuth]
 * @param {import('firebase-admin/firestore').Firestore} [customFirestore]
 */
export function createVerifyAdminTokenMiddleware(customAuth, customFirestore) {
  return async function verifyAdminTokenMiddleware(req, res, next) {
    const authClient = customAuth || auth;
    const firestoreClient = customFirestore || firestore;

    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || typeof authHeader !== 'string') {
        return res.status(401).json({ message: 'Sign in is required.' });
      }

      const [scheme, token] = authHeader.trim().split(/\s+/);
      if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) {
        return res.status(401).json({ message: 'Sign in is required.' });
      }

      if (!authClient) {
        return res.status(503).json({ message: 'Authentication service is currently unavailable.' });
      }

      let decodedToken;
      try {
        decodedToken = await authClient.verifyIdToken(token, true);
      } catch (error) {
        const code = error?.code || '';
        if (code === 'auth/id-token-expired') {
          return res.status(401).json({ message: 'Your session has expired. Please sign in again.', code: 'token-expired' });
        }
        if (code === 'auth/id-token-revoked') {
          return res.status(401).json({ message: 'Your session has been revoked. Please sign in again.', code: 'token-revoked' });
        }
        return res.status(401).json({ message: 'Invalid authentication credentials. Please sign in again.' });
      }

      if (!decodedToken || !decodedToken.uid) {
        return res.status(401).json({ message: 'Authentication failed. Invalid token claims.' });
      }

      // Enforce administrator custom claims
      if (decodedToken.admin !== true || decodedToken.role !== 'ADMIN') {
        return res.status(403).json({ message: 'Administrator access is required.' });
      }

      // Enforce email verification
      if (decodedToken.email_verified !== true) {
        return res.status(403).json({
          message: 'Email verification is required before administrator operations are permitted.',
          verificationRequired: true
        });
      }

      // Verify administrator profile in Firestore
      if (!firestoreClient) {
        return res.status(503).json({ message: 'Database service is currently unavailable.' });
      }

      const adminDoc = await firestoreClient.collection('admins').doc(decodedToken.uid).get();
      if (!adminDoc.exists) {
        return res.status(403).json({ message: 'Administrator profile does not exist.' });
      }

      const adminData = adminDoc.data() || {};
      if (adminData.active !== true) {
        return res.status(403).json({ message: 'Administrator account is deactivated or inactive.' });
      }

      // Attach trusted administrator context derived exclusively from verified token and Firestore
      req.admin = {
        uid: decodedToken.uid,
        email: decodedToken.email || adminData.email || '',
        name: adminData.name || decodedToken.name || 'Administrator',
        role: 'ADMIN',
        active: true
      };

      next();
    } catch (error) {
      next(error);
    }
  };
}

export const verifyAdminToken = createVerifyAdminTokenMiddleware();
