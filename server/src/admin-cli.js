import { randomBytes } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { fileURLToPath } from 'node:url';
import { auth as defaultAuth, firestore as defaultFirestore } from './firebase.js';

export class AdminProvisioningError extends Error {
  constructor(message, code = 'PROVISIONING_FAILED') {
    super(message);
    this.name = 'AdminProvisioningError';
    this.code = code;
  }
}

function normalizeEmail(email) {
  if (!email || typeof email !== 'string' || !email.trim()) {
    throw new AdminProvisioningError('An administrator email address is required.', 'INVALID_EMAIL');
  }
  const normalized = email.trim().toLowerCase();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(normalized)) {
    throw new AdminProvisioningError(`Invalid email address format: '${email}'`, 'INVALID_EMAIL');
  }
  return normalized;
}

/**
 * Validates password strength (at least 12 characters).
 *
 * @param {string} password
 * @returns {string} trimmed password
 */
export function validatePasswordStrength(password) {
  if (!password || typeof password !== 'string') {
    throw new AdminProvisioningError('Administrator password is required.', 'MISSING_PASSWORD');
  }
  const clean = password.trim();
  if (clean.length < 12) {
    throw new AdminProvisioningError('Administrator password must contain at least 12 characters.', 'PASSWORD_TOO_SHORT');
  }
  return clean;
}

/**
 * Prompts the operator for a password interactively, masking keystrokes with asterisks
 * and preventing password echo or history persistence.
 *
 * @param {string} [promptText]
 * @param {NodeJS.ReadableStream} [inputStream]
 * @param {NodeJS.WritableStream} [outputStream]
 * @returns {Promise<string>}
 */
export async function promptMaskedPassword(
  promptText = 'Enter administrator password: ',
  inputStream = process.stdin,
  outputStream = process.stdout
) {
  return new Promise((resolve, reject) => {
    outputStream.write(promptText);

    // If stream does not support raw mode (piped input, automated CI or test mocks)
    if (!inputStream.isTTY || typeof inputStream.setRawMode !== 'function') {
      let buffer = '';
      const onData = (chunk) => {
        buffer += chunk.toString();
        if (buffer.includes('\n') || buffer.includes('\r')) {
          inputStream.removeListener('data', onData);
          const firstLine = buffer.split(/[\r\n]/)[0].trim();
          outputStream.write('\n');
          resolve(firstLine);
        }
      };
      inputStream.on('data', onData);
      inputStream.once('end', () => {
        resolve(buffer.trim());
      });
      inputStream.once('error', reject);
      return;
    }

    let password = '';
    const wasRaw = inputStream.isRaw;
    inputStream.setRawMode(true);
    inputStream.resume();
    inputStream.setEncoding('utf8');

    const cleanup = () => {
      inputStream.removeListener('data', onChar);
      try {
        inputStream.setRawMode(wasRaw ?? false);
      } catch {}
      outputStream.write('\n');
    };

    const onChar = (char) => {
      if (char === '\n' || char === '\r' || char === '\u0004') {
        cleanup();
        resolve(password);
        return;
      }
      if (char === '\u0003') {
        cleanup();
        reject(new AdminProvisioningError('Password entry cancelled by user.', 'USER_CANCELLED'));
        return;
      }
      if (char === '\u0008' || char === '\x7f') {
        if (password.length > 0) {
          password = password.slice(0, -1);
          outputStream.write('\b \b');
        }
        return;
      }
      password += char;
      outputStream.write('*');
    };

    inputStream.on('data', onChar);
  });
}

/**
 * Asserts that the specified account is not registered as a customer to prevent accidental promotion.
 *
 * @param {string} uid
 * @param {string} email
 * @param {import('firebase-admin/firestore').Firestore} firestoreClient
 */
async function assertNotCustomerAccount(uid, email, firestoreClient) {
  if (!firestoreClient) return;

  try {
    if (uid) {
      const customerDoc = await firestoreClient.collection('customers').doc(uid).get();
      if (customerDoc.exists) {
        throw new AdminProvisioningError(
          `Cannot grant administrator privileges: User '${email}' is registered as a customer account. Administrator accounts must be distinct from customer accounts.`,
          'CUSTOMER_ACCOUNT_CONFLICT'
        );
      }
    }

    if (email) {
      const customerQuery = await firestoreClient.collection('customers')
        .where('email', '==', email)
        .limit(1)
        .get();
      if (!customerQuery.empty) {
        throw new AdminProvisioningError(
          `Cannot grant administrator privileges: Email '${email}' is associated with an existing customer account. Administrator accounts must be distinct from customer accounts.`,
          'CUSTOMER_ACCOUNT_CONFLICT'
        );
      }
    }
  } catch (error) {
    if (error instanceof AdminProvisioningError) throw error;
  }
}

/**
 * Creates a fresh administrator user account in Firebase Authentication in an UNVERIFIED state.
 *
 * Security Requirements Enforced:
 * 1. Passwords must be validated for strength (min 12 characters) and never logged.
 * 2. New accounts are created with emailVerified: false (no automatic verification).
 * 3. An out-of-band email verification link is generated via Firebase Admin SDK.
 * 4. Administrator custom claims { admin: true, role: 'ADMIN' } are NOT granted before genuine email verification.
 * 5. Active Firestore profile in `admins/{uid}` is NOT created before genuine email verification.
 * 6. Checks customer account conflict to prevent accidental customer promotion.
 *
 * @param {object} params
 * @param {string} params.email
 * @param {string} params.password - Validated password (at least 12 chars)
 * @param {string} [params.name]
 * @param {string} [params.phone]
 * @param {import('firebase-admin/auth').Auth} [params.authClient]
 * @param {import('firebase-admin/firestore').Firestore} [params.firestoreClient]
 */
export async function createAdministratorAccount({
  email,
  password,
  name,
  phone,
  authClient = defaultAuth,
  firestoreClient = defaultFirestore
}) {
  const normalizedEmail = normalizeEmail(email);

  if (!authClient) {
    throw new AdminProvisioningError('Firebase Authentication service is unavailable.', 'SERVICE_UNAVAILABLE');
  }
  if (!firestoreClient) {
    throw new AdminProvisioningError('Cloud Firestore service is unavailable.', 'SERVICE_UNAVAILABLE');
  }

  // Prevent customer account conflict
  await assertNotCustomerAccount(null, normalizedEmail, firestoreClient);

  // Check if user already exists
  let existingUser = null;
  try {
    existingUser = await authClient.getUserByEmail(normalizedEmail);
  } catch (error) {
    if (error?.code !== 'auth/user-not-found') {
      throw new AdminProvisioningError(`Failed to check existing Firebase user: ${error.message}`, 'AUTH_CHECK_FAILED');
    }
  }

  if (existingUser) {
    await assertNotCustomerAccount(existingUser.uid, normalizedEmail, firestoreClient);

    // If existing user already has a verified email, provision them immediately
    if (existingUser.emailVerified === true) {
      return provisionAdministrator({
        email: normalizedEmail,
        name,
        phone,
        authClient,
        firestoreClient
      });
    }

    // Existing user has unverified email: generate verification link and do not grant claims
    let verificationLink = '';
    try {
      if (typeof authClient.generateEmailVerificationLink === 'function') {
        verificationLink = await authClient.generateEmailVerificationLink(normalizedEmail);
      }
    } catch {}

    return {
      uid: existingUser.uid,
      email: normalizedEmail,
      name: name?.trim() || existingUser.displayName || 'MK JOURNEYS Administrator',
      emailVerified: false,
      verificationLink,
      isNewUser: false,
      status: 'PENDING_VERIFICATION'
    };
  }

  // Validate password strength
  const cleanPassword = validatePasswordStrength(password);

  let newUser;
  try {
    newUser = await authClient.createUser({
      email: normalizedEmail,
      password: cleanPassword,
      displayName: name?.trim() || 'MK JOURNEYS Administrator',
      phoneNumber: phone?.trim() || undefined,
      emailVerified: false // Strictly false: genuine email verification required
    });
  } catch (error) {
    throw new AdminProvisioningError(`Failed to create Firebase user: ${error.message}`, 'USER_CREATION_FAILED');
  }

  // Generate genuine email verification link using Firebase Admin SDK
  let verificationLink = '';
  try {
    if (typeof authClient.generateEmailVerificationLink === 'function') {
      verificationLink = await authClient.generateEmailVerificationLink(normalizedEmail);
    }
  } catch {}

  // NOTE: Administrator custom claims and active Firestore profiles are NOT created
  // until genuine email verification is completed and the operator executes provisionAdministrator.

  return {
    uid: newUser.uid,
    email: normalizedEmail,
    name: newUser.displayName,
    emailVerified: false,
    verificationLink,
    isNewUser: true,
    status: 'PENDING_VERIFICATION'
  };
}

/**
 * Provisions an administrator account from an existing, verified Firebase Authentication user.
 *
 * Requirements enforced:
 * 1. Checks customer account conflict.
 * 2. Strictly enforces userRecord.emailVerified === true.
 * 3. Assigns custom claims: { admin: true, role: 'ADMIN' }.
 * 4. Creates or updates `admins/{uid}` profile in Firestore with active: true.
 *
 * @param {object} params
 * @param {string} params.email
 * @param {string} [params.name]
 * @param {string} [params.phone]
 * @param {import('firebase-admin/auth').Auth} [params.authClient]
 * @param {import('firebase-admin/firestore').Firestore} [params.firestoreClient]
 */
export async function provisionAdministrator({
  email,
  name,
  phone,
  authClient = defaultAuth,
  firestoreClient = defaultFirestore
}) {
  const normalizedEmail = normalizeEmail(email);

  if (!authClient) {
    throw new AdminProvisioningError('Firebase Authentication service is unavailable.', 'SERVICE_UNAVAILABLE');
  }
  if (!firestoreClient) {
    throw new AdminProvisioningError('Cloud Firestore service is unavailable.', 'SERVICE_UNAVAILABLE');
  }

  // Step 1: Look up existing user in Firebase Authentication
  let userRecord;
  try {
    userRecord = await authClient.getUserByEmail(normalizedEmail);
  } catch (error) {
    const code = error?.code || '';
    if (code === 'auth/user-not-found') {
      throw new AdminProvisioningError(
        `Cannot provision administrator: No Firebase Authentication account exists for '${normalizedEmail}'. Use create to create an account first.`,
        'USER_NOT_FOUND'
      );
    }
    throw new AdminProvisioningError(`Failed to fetch user by email: ${error.message || 'Unknown error'}`, 'AUTH_LOOKUP_FAILED');
  }

  // Step 2: Prevent customer account promotion
  await assertNotCustomerAccount(userRecord.uid, normalizedEmail, firestoreClient);

  // Step 3: Strictly enforce verified email
  if (userRecord.emailVerified !== true) {
    throw new AdminProvisioningError(
      `Cannot provision administrator: The account for '${normalizedEmail}' does not have a verified email. Email verification is strictly required before administrator privileges can be granted.`,
      'EMAIL_NOT_VERIFIED'
    );
  }

  // Step 4: Set custom claims preserving unrelated claims
  const existingClaims = userRecord.customClaims || {};
  const updatedClaims = {
    ...existingClaims,
    admin: true,
    role: 'ADMIN'
  };

  try {
    await authClient.setCustomUserClaims(userRecord.uid, updatedClaims);
  } catch (error) {
    throw new AdminProvisioningError(`Failed to assign administrator custom claims: ${error.message || 'Unknown error'}`, 'CLAIMS_UPDATE_FAILED');
  }

  // Step 5: Create or update Firestore profile in `admins/{uid}`
  const adminRef = firestoreClient.collection('admins').doc(userRecord.uid);
  const existingDoc = await adminRef.get();
  const existingData = existingDoc.exists ? existingDoc.data() : {};
  const serverTime = FieldValue.serverTimestamp();

  const adminProfile = {
    uid: userRecord.uid,
    email: normalizedEmail,
    name: name?.trim() || userRecord.displayName || existingData.name || 'Administrator',
    phone: phone?.trim() || userRecord.phoneNumber || existingData.phone || '',
    role: 'ADMIN',
    active: true,
    createdAt: existingData.createdAt || serverTime,
    updatedAt: serverTime
  };

  try {
    await adminRef.set(adminProfile, { merge: true });
  } catch (error) {
    throw new AdminProvisioningError(`Failed to persist administrator profile to Cloud Firestore: ${error.message || 'Unknown error'}`, 'FIRESTORE_WRITE_FAILED');
  }

  return {
    uid: userRecord.uid,
    email: normalizedEmail,
    name: adminProfile.name,
    role: 'ADMIN',
    active: true,
    claims: updatedClaims,
    isNewUser: false
  };
}

export const provisionAdmin = provisionAdministrator;

/**
 * Deactivates an administrator profile in Firestore and revokes active tokens.
 */
export async function deactivateAdministrator({
  email,
  authClient = defaultAuth,
  firestoreClient = defaultFirestore
}) {
  const normalizedEmail = normalizeEmail(email);
  const userRecord = await authClient.getUserByEmail(normalizedEmail);

  await firestoreClient.collection('admins').doc(userRecord.uid).set({
    active: false,
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });

  await authClient.revokeRefreshTokens(userRecord.uid);

  return {
    uid: userRecord.uid,
    email: normalizedEmail,
    active: false,
    tokensRevoked: true
  };
}

/**
 * Reactivates an administrator profile in Firestore.
 */
export async function reactivateAdministrator({
  email,
  authClient = defaultAuth,
  firestoreClient = defaultFirestore
}) {
  const normalizedEmail = normalizeEmail(email);
  const userRecord = await authClient.getUserByEmail(normalizedEmail);

  await firestoreClient.collection('admins').doc(userRecord.uid).set({
    active: true,
    updatedAt: FieldValue.serverTimestamp()
  }, { merge: true });

  return {
    uid: userRecord.uid,
    email: normalizedEmail,
    active: true
  };
}

/**
 * Revokes all active refresh tokens for an administrator.
 */
export async function revokeAdministratorTokens({
  email,
  authClient = defaultAuth
}) {
  const normalizedEmail = normalizeEmail(email);
  const userRecord = await authClient.getUserByEmail(normalizedEmail);
  await authClient.revokeRefreshTokens(userRecord.uid);
  return { uid: userRecord.uid, email: normalizedEmail, tokensRevoked: true };
}

// CLI execution handler
async function runCli() {
  const args = process.argv.slice(2);
  const command = args[0] && !args[0].startsWith('-') && !args[0].includes('@') ? args[0].toLowerCase() : 'provision';
  let email = '';
  let name = '';
  let phone = '';

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    // Explicit security protection: reject passwords supplied via command line flags
    if (arg === '--password' || arg.startsWith('--password=') || arg === '-p') {
      console.error(`
[SECURITY ERROR] Supplying passwords via command-line arguments is forbidden.
Passwords must be entered securely via the interactive prompt to prevent exposure in shell history and process lists.
`);
      process.exit(1);
    }

    if (arg === '--email' && args[i + 1]) {
      email = args[++i];
    } else if (arg.startsWith('--email=')) {
      email = arg.split('=')[1];
    } else if (arg === '--name' && args[i + 1]) {
      name = args[++i];
    } else if (arg.startsWith('--name=')) {
      name = arg.split('=')[1];
    } else if (arg === '--phone' && args[i + 1]) {
      phone = args[++i];
    } else if (arg.startsWith('--phone=')) {
      phone = arg.split('=')[1];
    } else if (!email && !arg.startsWith('-') && arg !== command) {
      email = arg;
    }
  }

  if (!email) {
    console.error(`
===================================================================
MK JOURNEYS - Administrator Provisioning & Management CLI
===================================================================

Commands:
  node server/src/admin-cli.js create <email> [--name="<name>"] [--phone="<phone>"]
  node server/src/admin-cli.js provision <email> [--name="<name>"]
  node server/src/admin-cli.js deactivate <email>
  node server/src/admin-cli.js reactivate <email>
  node server/src/admin-cli.js revoke-tokens <email>

Examples:
  node server/src/admin-cli.js create admin@mkjourneys.com --name="Operations Lead"
  node server/src/admin-cli.js provision admin@mkjourneys.com
  node server/src/admin-cli.js deactivate former-admin@mkjourneys.com

Security Requirements:
  1. Operator must have GOOGLE_APPLICATION_CREDENTIALS configured.
  2. Passwords are entered securely via masked prompt (never via CLI flags).
  3. New accounts must complete genuine email verification before promotion.
  4. Cannot promote an existing customer account.
===================================================================
`);
    process.exit(1);
  }

  try {
    let result;
    if (command === 'create') {
      console.log(`[PROVISIONING] Preparing to create fresh administrator account for: ${email}`);
      const pass1 = await promptMaskedPassword('Enter administrator password (min 12 chars): ');
      validatePasswordStrength(pass1);
      const pass2 = await promptMaskedPassword('Confirm administrator password: ');
      if (pass1 !== pass2) {
        throw new AdminProvisioningError('Passwords do not match. Account creation aborted.', 'PASSWORD_MISMATCH');
      }

      result = await createAdministratorAccount({ email, password: pass1, name, phone });

      console.log(`
===================================================================
[SUCCESS] Administrator Account Created — ACTION REQUIRED
===================================================================
  Action:             CREATE (PENDING EMAIL VERIFICATION)
  UID:                ${result.uid}
  Email:              ${result.email}
  Email Verified:     ${result.emailVerified}
  Status:             UNVERIFIED — Administrator privileges NOT YET granted.

-------------------------------------------------------------------
REQUIRED NEXT STEPS FOR OPERATOR:
1. Complete email verification by opening the following URL:
   ${result.verificationLink || '[Action link generated by Firebase Auth]'}

2. Once email verification is complete, execute:
   node server/src/admin-cli.js provision ${result.email}
   This will assign administrator custom claims and activate the profile.
===================================================================
`);
      process.exit(0);
    } else if (command === 'deactivate') {
      console.log(`[DEACTIVATING] Deactivating administrator account for: ${email}...`);
      result = await deactivateAdministrator({ email });
    } else if (command === 'reactivate') {
      console.log(`[REACTIVATING] Reactivating administrator account for: ${email}...`);
      result = await reactivateAdministrator({ email });
    } else if (command === 'revoke-tokens') {
      console.log(`[REVOKING] Revoking active tokens for: ${email}...`);
      result = await revokeAdministratorTokens({ email });
    } else {
      console.log(`[PROVISIONING] Verifying & provisioning administrator account for: ${email}...`);
      result = await provisionAdministrator({ email, name, phone });
    }

    console.log(`
===================================================================
[SUCCESS] Administrator Operation Completed
===================================================================
  Action:       ${command.toUpperCase()}
  UID:          ${result.uid}
  Email:        ${result.email}
  ${result.name ? `Name:         ${result.name}\n  ` : ''}${result.role ? `Role:         ${result.role}\n  ` : ''}Active:       ${result.active !== undefined ? result.active : true}
  Status:       Credentials verified, custom claims & Firestore profile synchronized.
===================================================================
`);
    process.exit(0);
  } catch (error) {
    console.error(`\n[ERROR] ${error.message}\n`);
    process.exit(1);
  }
}

const isDirectRun = Boolean(
  process.argv[1] &&
  fileURLToPath(import.meta.url).replace(/[/\\]/g, '/').toLowerCase() === process.argv[1].replace(/[/\\]/g, '/').toLowerCase()
);

if (isDirectRun) {
  void runCli();
}
