import { describe, expect, it } from 'vitest';
import {
  EXPECTED_FIREBASE_PROJECT_ID,
  FirebaseInitializationError,
  auth,
  firebaseApp,
  firestore,
  initializeFirebaseAdmin,
  validateFirebaseEnvironment,
  verifyFirebaseConnectivity
} from '../src/firebase.js';

describe('Firebase Admin SDK foundation', () => {
  it('identifies the expected project ID as mk-journeys-5cf75', () => {
    expect(EXPECTED_FIREBASE_PROJECT_ID).toBe('mk-journeys-5cf75');
  });

  it('initializes Firebase Admin successfully with configured Application Default Credentials', () => {
    const app = initializeFirebaseAdmin();
    expect(app).toBeDefined();
    if (process.env.FIRESTORE_EMULATOR_HOST) {
      expect(app.options.projectId).toBe('mk-journeys-test');
    } else {
      expect(app.options.projectId).toBe('mk-journeys-5cf75');
    }
  });

  it('exports valid reusable Firestore and Auth instances', () => {
    expect(firebaseApp).toBeDefined();
    expect(firestore).toBeDefined();
    expect(auth).toBeDefined();
    expect(firestore.databaseId).toBe('(default)');
  });

  it('prevents duplicate Firebase Admin app initialization', () => {
    const app1 = initializeFirebaseAdmin();
    const app2 = initializeFirebaseAdmin();
    expect(app1).toBe(app2);
  });

  it('rejects an incorrect project ID with a clear FirebaseInitializationError', () => {
    const orig = process.env.FIRESTORE_EMULATOR_HOST;
    delete process.env.FIRESTORE_EMULATOR_HOST;
    try {
      expect(() => validateFirebaseEnvironment('wrong-project-id')).toThrow(
        FirebaseInitializationError
      );
      expect(() => validateFirebaseEnvironment('wrong-project-id')).toThrow(
        /Configured project ID 'wrong-project-id' does not match expected project ID 'mk-journeys-5cf75'/
      );
    } finally {
      if (orig) process.env.FIRESTORE_EMULATOR_HOST = orig;
    }
  });

  it('rejects production project ID mk-journeys-5cf75 during emulator tests', () => {
    const originalEmulator = process.env.FIRESTORE_EMULATOR_HOST;
    try {
      process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
      expect(() => validateFirebaseEnvironment('mk-journeys-5cf75')).toThrow(
        FirebaseInitializationError
      );
      expect(() => validateFirebaseEnvironment('mk-journeys-5cf75')).toThrow(
        /Explicit Guard Rejection: Production project ID 'mk-journeys-5cf75' cannot be used during emulator tests/
      );
    } finally {
      if (originalEmulator) {
        process.env.FIRESTORE_EMULATOR_HOST = originalEmulator;
      } else {
        delete process.env.FIRESTORE_EMULATOR_HOST;
      }
    }
  });

  it('rejects non-local emulator host configurations', () => {
    const originalEmulator = process.env.FIRESTORE_EMULATOR_HOST;
    try {
      process.env.FIRESTORE_EMULATOR_HOST = '192.168.1.100:8080';
      expect(() => validateFirebaseEnvironment('mk-journeys-test')).toThrow(
        FirebaseInitializationError
      );
      expect(() => validateFirebaseEnvironment('mk-journeys-test')).toThrow(
        /Insecure emulator host/
      );
    } finally {
      if (originalEmulator) {
        process.env.FIRESTORE_EMULATOR_HOST = originalEmulator;
      } else {
        delete process.env.FIRESTORE_EMULATOR_HOST;
      }
    }
  });

  it('validates local emulator host with isolated test project ID', () => {
    const originalEmulator = process.env.FIRESTORE_EMULATOR_HOST;
    try {
      process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
      expect(() => validateFirebaseEnvironment('mk-journeys-test')).not.toThrow();
    } finally {
      if (originalEmulator) {
        process.env.FIRESTORE_EMULATOR_HOST = originalEmulator;
      } else {
        delete process.env.FIRESTORE_EMULATOR_HOST;
      }
    }
  });

  it('performs a non-destructive Firestore connectivity check without modifying data', async () => {
    const result = await verifyFirebaseConnectivity();
    expect(result.success).toBe(true);
    if (process.env.FIRESTORE_EMULATOR_HOST) {
      expect(result.projectId).toBe('mk-journeys-test');
    } else {
      expect(result.projectId).toBe('mk-journeys-5cf75');
    }
    expect(result.databaseId).toBe('(default)');
    expect(typeof result.collectionsCount).toBe('number');
  });
});
