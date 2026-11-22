import fs from 'node:fs';
import { initializeApp, getApps, getApp, applicationDefault, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';

export class FirebaseInitializationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FirebaseInitializationError';
  }
}

export const EXPECTED_FIREBASE_PROJECT_ID = 'mk-journeys-5cf75';

/**
 * Validates the credentials environment without leaking sensitive information.
 *
 * @param {string} projectId
 */
export function validateFirebaseEnvironment(projectId = EXPECTED_FIREBASE_PROJECT_ID) {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST?.trim();

  // Strict emulator isolation checks
  if (emulatorHost) {
    const isLocal = /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(emulatorHost);
    if (!isLocal) {
      throw new FirebaseInitializationError(
        `Firebase Admin initialization failed: Insecure emulator host '${emulatorHost}'. Emulator host must be a local address (127.0.0.1 or localhost).`
      );
    }
    if (projectId === EXPECTED_FIREBASE_PROJECT_ID) {
      throw new FirebaseInitializationError(
        `Firebase Admin initialization failed: Explicit Guard Rejection: Production project ID '${EXPECTED_FIREBASE_PROJECT_ID}' cannot be used during emulator tests. Use an isolated test project ID such as 'mk-journeys-test'.`
      );
    }
    return;
  }

  // Production project ID check
  if (projectId && projectId !== EXPECTED_FIREBASE_PROJECT_ID) {
    throw new FirebaseInitializationError(
      `Firebase Admin initialization failed: Configured project ID '${projectId}' does not match expected project ID '${EXPECTED_FIREBASE_PROJECT_ID}'.`
    );
  }

  // 1. Check in-memory service account credential (e.g. Netlify/Vercel serverless environment)
  const rawKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY?.trim();
  if (rawKey) {
    let parsedKey;
    try {
      parsedKey = JSON.parse(rawKey.startsWith('{') ? rawKey : Buffer.from(rawKey, 'base64').toString('utf8'));
    } catch {
      throw new FirebaseInitializationError(
        'Firebase Admin initialization failed: FIREBASE_SERVICE_ACCOUNT_KEY environment variable is not valid JSON.'
      );
    }
    if (!parsedKey || typeof parsedKey !== 'object') {
      throw new FirebaseInitializationError(
        'Firebase Admin initialization failed: FIREBASE_SERVICE_ACCOUNT_KEY must contain a valid service account JSON object.'
      );
    }
    if (parsedKey.project_id && parsedKey.project_id !== EXPECTED_FIREBASE_PROJECT_ID) {
      throw new FirebaseInitializationError(
        `Firebase Admin initialization failed: Service account project ID '${parsedKey.project_id}' does not match expected project ID '${EXPECTED_FIREBASE_PROJECT_ID}'.`
      );
    }
    return;
  }

  // 2. Check filesystem credential (local development fallback)
  const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!credPath || !credPath.trim()) {
    throw new FirebaseInitializationError(
      'Firebase Admin initialization failed: GOOGLE_APPLICATION_CREDENTIALS environment variable is not configured. Set this environment variable to the path of your Google Cloud service account key file.'
    );
  }

  if (!fs.existsSync(credPath.trim())) {
    throw new FirebaseInitializationError(
      'Firebase Admin initialization failed: The service account key file specified by GOOGLE_APPLICATION_CREDENTIALS does not exist or is inaccessible.'
    );
  }
}

/**
 * Initializes and returns the Firebase Admin App instance.
 * Prevents duplicate Firebase Admin initialization across reloads.
 *
 * @param {object} [options]
 * @returns {import('firebase-admin/app').App}
 */
export function initializeFirebaseAdmin(options = {}) {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST?.trim();
  const defaultProjectId = emulatorHost ? 'mk-journeys-test' : EXPECTED_FIREBASE_PROJECT_ID;
  const projectId = options.projectId || process.env.FIREBASE_PROJECT_ID || defaultProjectId;

  // Prevent duplicate initialization
  const existingApps = getApps();
  if (existingApps.length > 0) {
    const app = existingApps[0];
    if (emulatorHost && app.options.projectId === EXPECTED_FIREBASE_PROJECT_ID) {
      throw new FirebaseInitializationError(
        `Firebase Admin is already initialized with production project ID '${EXPECTED_FIREBASE_PROJECT_ID}'. Cannot run emulator tests.`
      );
    }
    if (!emulatorHost && app.options.projectId && app.options.projectId !== EXPECTED_FIREBASE_PROJECT_ID) {
      throw new FirebaseInitializationError(
        `Firebase Admin is already initialized with unexpected project ID '${app.options.projectId}'. Expected '${EXPECTED_FIREBASE_PROJECT_ID}'.`
      );
    }
    return app;
  }

  validateFirebaseEnvironment(projectId);

  try {
    const appConfig = { projectId };
    // In emulator mode, do not use production credentials
    if (!emulatorHost) {
      const rawKey = process.env.FIREBASE_SERVICE_ACCOUNT_KEY?.trim();
      if (rawKey) {
        const parsedKey = JSON.parse(rawKey.startsWith('{') ? rawKey : Buffer.from(rawKey, 'base64').toString('utf8'));
        appConfig.credential = cert(parsedKey);
      } else {
        appConfig.credential = applicationDefault();
      }
    }
    const app = initializeApp(appConfig);
    return app;
  } catch (error) {
    if (error instanceof FirebaseInitializationError) {
      throw error;
    }
    throw new FirebaseInitializationError(
      `Firebase Admin initialization failed: ${error.message || 'Unable to initialize Firebase Admin SDK.'}`
    );
  }
}

// Global singleton cache across development restarts
const firebaseGlobal = globalThis;

let cachedApp = null;
if (getApps().length > 0) {
  cachedApp = getApp();
} else if (process.env.FIREBASE_SERVICE_ACCOUNT_KEY || process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.FIRESTORE_EMULATOR_HOST) {
  try {
    cachedApp = firebaseGlobal.__FIREBASE_ADMIN_APP__ ?? initializeFirebaseAdmin();
    if (process.env.NODE_ENV !== 'production') {
      firebaseGlobal.__FIREBASE_ADMIN_APP__ = cachedApp;
    }
  } catch {
    // Retain null if initialization fails at top-level; explicit calls will throw clear error
    cachedApp = null;
  }
}

export const firebaseApp = cachedApp ?? (getApps().length > 0 ? getApp() : null);

export const firestore = firebaseApp ? getFirestore(firebaseApp) : null;

export const auth = firebaseApp ? getAuth(firebaseApp) : null;

/**
 * Performs a minimal, non-destructive read-only connectivity check with Firestore.
 * Does NOT create, modify, or delete any collections or documents.
 *
 * @returns {Promise<{ success: boolean, projectId: string, databaseId: string, collectionsCount: number }>}
 */
export async function verifyFirebaseConnectivity() {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST?.trim();
  const app = firebaseApp ?? initializeFirebaseAdmin();
  const defaultProjectId = emulatorHost ? 'mk-journeys-test' : EXPECTED_FIREBASE_PROJECT_ID;
  const projectId = app.options.projectId || defaultProjectId;

  if (!emulatorHost && projectId !== EXPECTED_FIREBASE_PROJECT_ID) {
    throw new FirebaseInitializationError(
      `Connected Firebase project ID '${projectId}' does not match expected '${EXPECTED_FIREBASE_PROJECT_ID}'.`
    );
  }

  const db = firestore ?? getFirestore(app);
  // Minimal non-destructive check: list collection references without writing or mutating data
  const collections = await db.listCollections();

  return {
    success: true,
    projectId,
    databaseId: db.databaseId || '(default)',
    collectionsCount: collections.length
  };
}
