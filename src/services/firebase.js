import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  signOut,
  updateProfile
} from 'firebase/auth';
import { DISPOSABLE_EMAIL_DOMAINS, isDisposableEmail } from '../../shared/disposableEmail.js';

export { DISPOSABLE_EMAIL_DOMAINS, isDisposableEmail };

export const EXPECTED_FIREBASE_PROJECT_ID = 'mk-journeys-5cf75';
const PLACEHOLDER_API_KEY = 'AIzaSy-PLACEHOLDER-KEY-PLEASE-CONFIGURE';

// Vite environment variables for public client configuration (safe across Vite and Node test runners)
const env = (typeof import.meta !== 'undefined' && import.meta.env) ? import.meta.env : (typeof process !== 'undefined' && process.env ? process.env : {});
const rawApiKey = env.VITE_FIREBASE_API_KEY;
const authDomain = env.VITE_FIREBASE_AUTH_DOMAIN || `${EXPECTED_FIREBASE_PROJECT_ID}.firebaseapp.com`;
const projectId = env.VITE_FIREBASE_PROJECT_ID || EXPECTED_FIREBASE_PROJECT_ID;
const storageBucket = env.VITE_FIREBASE_STORAGE_BUCKET || `${EXPECTED_FIREBASE_PROJECT_ID}.firebasestorage.app`;
const messagingSenderId = env.VITE_FIREBASE_MESSAGING_SENDER_ID;
const appId = env.VITE_FIREBASE_APP_ID;

export const firebaseConfig = {
  apiKey: rawApiKey && rawApiKey.trim() ? rawApiKey.trim() : PLACEHOLDER_API_KEY,
  authDomain,
  projectId,
  storageBucket,
  messagingSenderId: messagingSenderId || '',
  appId: appId || ''
};

/**
 * Checks whether the client environment provides a genuine Firebase Web API key.
 *
 * @returns {boolean}
 */
export function isFirebaseConfigured() {
  return Boolean(
    rawApiKey &&
    rawApiKey.trim() &&
    rawApiKey !== PLACEHOLDER_API_KEY &&
    !rawApiKey.includes('placeholder') &&
    !rawApiKey.includes('your_')
  );
}

/**
 * Initializes and returns the Firebase Web App singleton instance.
 *
 * @returns {import('firebase/app').FirebaseApp}
 */
export function initializeFirebaseClient() {
  const existingApps = getApps();
  if (existingApps.length > 0) {
    return existingApps[0];
  }
  return initializeApp(firebaseConfig);
}

export const firebaseApp = initializeFirebaseClient();
export const auth = getAuth(firebaseApp);

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

/**
 * Maps common Firebase Authentication error codes to user-friendly messages.
 *
 * @param {any} error
 * @returns {string|null}
 */
export function mapFirebaseError(error) {
  if (!error) return '';
  const code = typeof error === 'string' ? error : error?.code || '';

  // Suppress deliberate user cancellation without showing error alerts
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return null;
  }

  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'The email address or password you entered is incorrect.';
    case 'auth/email-already-in-use':
      return 'Unable to complete registration with these details. Please verify your information, sign in if you already have an account, or use password recovery.';
    case 'auth/weak-password':
      return 'Password should be at least 12 characters long.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/too-many-requests':
      return 'Too many unsuccessful attempts. Please wait a moment and try again.';
    case 'auth/network-request-failed':
      return 'Network connection issue. Please check your internet connection and try again.';
    case 'auth/popup-blocked':
      return 'The sign-in popup was blocked by your browser. Please allow popups or try again.';
    case 'auth/requires-recent-login':
      return 'This action requires recent authentication. Please sign in again.';
    case 'auth/operation-not-allowed':
      return 'This sign-in method is not enabled. Please contact support or sign in with another method.';
    default:
      if (typeof error?.message === 'string' && error.message && !error.message.includes('Firebase:')) {
        return error.message;
      }
      return 'Authentication could not be completed. Please try again.';
  }
}

/**
 * Asserts that client configuration is populated before attempting network auth.
 */
function assertFirebaseConfigured() {
  if (!isFirebaseConfigured()) {
    throw new Error(
      'Firebase Authentication is not yet configured locally. Please configure VITE_FIREBASE_API_KEY in your .env file.'
    );
  }
}

/**
 * Initiates Google Sign-In with popup, falling back to redirect if popups are blocked.
 * Must only be invoked in direct response to user interaction.
 *
 * @returns {Promise<import('firebase/auth').User|null>}
 */
export async function signInWithGoogle() {
  assertFirebaseConfigured();

  try {
    const result = await signInWithPopup(auth, googleProvider);
    return result.user;
  } catch (error) {
    if (error?.code === 'auth/popup-closed-by-user' || error?.code === 'auth/cancelled-popup-request') {
      return null;
    }
    if (error?.code === 'auth/popup-blocked') {
      // Direct user action fallback for mobile or strict popup-blocking policies
      await signInWithRedirect(auth, googleProvider);
      return null;
    }
    throw error;
  }
}

/**
 * Safely inspects any pending redirect login result during application initialization.
 * Never initiates a redirect; only retrieves results if one completed.
 *
 * @returns {Promise<import('firebase/auth').User|null>}
 */
export async function checkRedirectResult() {
  if (!isFirebaseConfigured()) return null;
  try {
    const result = await getRedirectResult(auth);
    return result?.user || null;
  } catch (error) {
    if (error?.code === 'auth/popup-closed-by-user' || error?.code === 'auth/cancelled-popup-request') {
      return null;
    }
    throw error;
  }
}

/**
 * Signs in a customer with email and password.
 *
 * @param {string} email
 * @param {string} password
 * @returns {Promise<import('firebase/auth').User>}
 */
export async function signInWithEmail(email, password) {
  assertFirebaseConfigured();
  const credential = await signInWithEmailAndPassword(auth, email.trim(), password);
  return credential.user;
}

/**
 * Registers a new customer with email and password, updates profile, and dispatches verification email.
 *
 * @param {string} email
 * @param {string} password
 * @param {string} [displayName]
 * @param {string} [phone]
 * @returns {Promise<import('firebase/auth').User>}
 */
export async function registerWithEmail(email, password, displayName = '', phone = '') {
  const normalizedEmail = typeof email === 'string' ? email.trim() : '';
  if (isDisposableEmail(normalizedEmail)) {
    throw new Error('Please use a permanent personal or business email address. Disposable email domains are not permitted.');
  }
  assertFirebaseConfigured();
  const credential = await createUserWithEmailAndPassword(auth, normalizedEmail, password);
  const user = credential.user;

  if (displayName && displayName.trim()) {
    try {
      await updateProfile(user, { displayName: displayName.trim() });
    } catch {
      // Profile update non-critical if account was created
    }
  }

  // Send email verification immediately upon registration
  try {
    await sendEmailVerification(user);
  } catch {
    // Non-blocking; user can resend from /verify-email
  }

  return user;
}

/**
 * Sends or resends an email verification message to the customer.
 *
 * @param {import('firebase/auth').User} [targetUser]
 * @returns {Promise<void>}
 */
export async function sendEmailVerificationLink(targetUser = auth.currentUser) {
  if (!targetUser) {
    throw new Error('No authenticated customer found to receive verification email.');
  }
  await sendEmailVerification(targetUser);
}

/**
 * Dispatches a password reset email through Firebase.
 *
 * @param {string} email
 * @returns {Promise<void>}
 */
export async function sendPasswordReset(email) {
  assertFirebaseConfigured();
  await sendPasswordResetEmail(auth, email.trim());
}

/**
 * Reloads the current user profile from Firebase to refresh email verification status.
 *
 * @returns {Promise<import('firebase/auth').User|null>}
 */
export async function reloadCurrentUser() {
  if (!auth.currentUser) return null;
  await auth.currentUser.reload();
  return auth.currentUser;
}

/**
 * Signs out the current Firebase customer.
 * Does not touch or clear administrator sessions or cookies.
 *
 * @returns {Promise<void>}
 */
export async function logOutFirebase() {
  await signOut(auth);
}

/**
 * Helper to retrieve the current customer's Firebase ID token for future API requests.
 *
 * @param {boolean} [forceRefresh=false]
 * @returns {Promise<string|null>}
 */
export async function getFirebaseIdToken(forceRefresh = false) {
  if (!auth.currentUser) return null;
  return auth.currentUser.getIdToken(forceRefresh);
}
