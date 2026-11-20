import argon2 from 'argon2';
import compression from 'compression';
import cors from 'cors';
import express, { NextFunction, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import puppeteer from 'puppeteer';
import QRCode from 'qrcode';
import { BookingStatus, PaymentStatus, Prisma, UserRole, WhatsAppNotificationEvent, WhatsAppRecipientType } from '@prisma/client';
import { z } from 'zod';
import { config, hasMailConfiguration, hasWhatsAppConfiguration } from './config.js';
import { prisma } from './db.js';
import { sendPasswordResetEmail, sendVerificationEmail } from './mail.js';
import { bookingReference, csvCell, encryptAadhaar, hashToken, newOpaqueToken, safePublicUrl } from './utils.js';
import { formatTicketDateTime, getDefaultTicketLogoDataUrl, renderTicketHtml } from './ticket.js';
import {
  enqueueWhatsAppNotification,
  processWhatsAppWebhook,
  verifyWhatsAppWebhookChallenge,
  verifyWhatsAppWebhookSignature
} from './whatsapp.js';

class HttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

const asyncRoute = (handler: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => { void handler(req, res).catch(next); };

const requiredUser = (req: Request): NonNullable<Request['auth']> => {
  if (!req.auth) throw new HttpError(401, 'Sign in is required.');
  return req.auth;
};
const requiredCustomer = (req: Request): NonNullable<Request['auth']> => {
  const user = requiredUser(req);
  if (user.role !== UserRole.CUSTOMER) throw new HttpError(403, 'Customer access is required.');
  return user;
};
function readCookie(req: Request, name: string): string | undefined {
  const pair = req.get('cookie')?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  if (!pair) return undefined;
  try { return decodeURIComponent(pair.slice(name.length + 1)); } catch { return undefined; }
}

const adminOnly = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.auth) return next(new HttpError(401, 'Sign in is required.'));
  if (req.auth.role !== UserRole.ADMIN) return next(new HttpError(403, 'Administrator access is required.'));
  next();
};

const emailSchema = z.string().trim().email().max(254).transform((value) => value.toLowerCase());
const phoneSchema = z.string().trim().regex(/^[+\d][\d\s()-]{6,19}$/, 'Enter a valid phone number.');
const passwordSchema = z.string().min(12).max(128);
const emptyOrEmailSchema = z.union([z.literal(''), emailSchema]);
const emptyOrPhoneSchema = z.union([z.literal(''), phoneSchema]);
const listPaginationSchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50)
});
const paymentTransitions: Record<PaymentStatus, PaymentStatus[]> = {
  PENDING: [PaymentStatus.INSTRUCTIONS_SENT, PaymentStatus.REPORTED],
  INSTRUCTIONS_SENT: [PaymentStatus.REPORTED, PaymentStatus.VERIFIED],
  REPORTED: [PaymentStatus.INSTRUCTIONS_SENT, PaymentStatus.VERIFIED],
  VERIFIED: [PaymentStatus.REFUND_PENDING, PaymentStatus.REFUNDED],
  REFUND_PENDING: [PaymentStatus.VERIFIED, PaymentStatus.REFUNDED],
  REFUNDED: []
};
const adminSettingsSchema = z.object({
  companyName: z.string().trim().min(2).max(100),
  websiteName: z.string().trim().min(2).max(100),
  contactEmail: emptyOrEmailSchema,
  contactPhone: emptyOrPhoneSchema,
  whatsappPhone: z.string().trim().max(20),
  logoDataUrl: z.string().max(18_000).refine(
    (value) => value === '' || /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value),
    'Upload a PNG, JPEG or WebP logo.'
  ),
  maintenanceMode: z.boolean(),
  bookingsEnabled: z.boolean(),
  announcementMessage: z.string().trim().max(200),
  maxPassengersPerBooking: z.number().int().min(1).max(21),
  seatLockMinutes: z.number().int().min(1).max(30),
  allowCancellationRequests: z.boolean(),
  cancellationPolicy: z.string().trim().max(500),
  ticketFooter: z.string().trim().max(180)
}).strict();
type AdminSettings = z.infer<typeof adminSettingsSchema>;
const defaultAdminSettings: AdminSettings = {
  companyName: 'MK JOURNEYS',
  websiteName: 'MK JOURNEYS',
  contactEmail: '',
  contactPhone: '',
  whatsappPhone: config.adminPhone,
  logoDataUrl: '',
  maintenanceMode: false,
  bookingsEnabled: true,
  announcementMessage: '',
  maxPassengersPerBooking: 21,
  seatLockMinutes: 5,
  allowCancellationRequests: true,
  cancellationPolicy: 'Cancellation requests are reviewed by the MK JOURNEYS team.',
  ticketFooter: 'Scan the QR code to verify your ticket'
};
const profileSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: emailSchema,
  phone: phoneSchema
});
const passengerSchema = z.object({
  seatNumber: z.number().int().min(1).max(21),
  fullName: z.string().trim().min(2).max(100),
  email: emailSchema,
  phone: phoneSchema,
  address: z.string().trim().min(5).max(500),
  emergencyName: z.string().trim().min(2).max(100),
  emergencyPhone: phoneSchema,
  aadhaarNumber: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().regex(/^\d{12}$/, 'Enter a valid 12-digit Aadhaar number.').optional()
  )
});
const encryptedAadhaar = (value?: string) => {
  if (!value) return {};
  if (!config.aadhaarEncryptionKey) throw new HttpError(503, 'Aadhaar storage is unavailable until encryption is configured.');
  return { aadhaarEncrypted: encryptAadhaar(value, Buffer.from(config.aadhaarEncryptionKey, 'base64')) };
};
const safeUser = (user: { id: string; name: string; email: string; phone: string; role: UserRole }) => ({
  id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role
});

const app = express();
interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}
app.disable('x-powered-by');
app.set('trust proxy', config.nodeEnv === 'production' ? 1 : false);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(compression());
app.use(cors({
  origin(origin, callback) {
    if (!origin || config.webOrigins.includes(origin)) return callback(null, true);
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type']
}));
app.use(express.json({
  limit: '32kb',
  type: 'application/json',
  verify(req, _res, buffer) {
    (req as RawBodyRequest).rawBody = Buffer.from(buffer);
  }
}));

app.use((req, _res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const origin = req.get('origin');
    const isWhatsAppWebhook = req.path === '/api/whatsapp/webhook';
    if (!isWhatsAppWebhook && (!origin || !config.webOrigins.includes(origin))) {
      return next(new HttpError(403, 'Request origin is not allowed.'));
    }
    if (!req.is('application/json')) return next(new HttpError(415, 'Requests must use application/json.'));
  }
  next();
});

app.use((req, _res, next) => {
  void (async () => {
    const token = readCookie(req, config.cookieName);
    if (!token) return;
    const session = await prisma.session.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: { select: { id: true, role: true } } }
    });
    if (session && session.expiresAt > new Date()) {
      req.auth = { userId: session.userId, role: session.user.role };
    } else if (session) {
      await prisma.session.delete({ where: { id: session.id } });
    }
  })().then(() => next()).catch(next);
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many attempts. Please wait and try again.' }
});
const recoveryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many account recovery attempts. Please wait and try again.' }
});
const resendVerificationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 3,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many verification requests. Please try again later.' }
});
const bookingLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false
});
const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false
});

async function getActiveTrip() {
  const trip = await prisma.trip.findFirst({ where: { bookingOpen: true }, orderBy: { createdAt: 'asc' } });
  if (!trip) throw new HttpError(503, 'Booking is currently unavailable.');
  return trip;
}

async function getFirstTrip() {
  const trip = await prisma.trip.findFirst({ orderBy: { createdAt: 'asc' } });
  if (!trip) throw new HttpError(503, 'Trip seating is not configured.');
  return trip;
}

async function getAdminSettings(): Promise<AdminSettings> {
  const stored = await prisma.appSetting.findUnique({ where: { key: 'adminSettings' }, select: { value: true } });
  if (stored) {
    let value: unknown;
    try {
      value = JSON.parse(stored.value);
    } catch {
      throw new Error('Stored administrator settings are invalid JSON.');
    }
    const parsed = adminSettingsSchema.safeParse(value);
    if (!parsed.success) throw new Error('Stored administrator settings failed validation.');
    return parsed.data;
  }
  const [legacyPhone, legacyAnnouncement] = await Promise.all([
    prisma.appSetting.findUnique({ where: { key: 'whatsappPhone' }, select: { value: true } }),
    prisma.appSetting.findUnique({ where: { key: 'bookingAnnouncement' }, select: { value: true } })
  ]);
  return {
    ...defaultAdminSettings,
    whatsappPhone: legacyPhone?.value || config.adminPhone,
    announcementMessage: legacyAnnouncement?.value || ''
  };
}

function setSessionCookie(res: Response, token: string, expiresAt: Date) {
  res.cookie(config.cookieName, token, {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: config.cookieSameSite,
    expires: expiresAt,
    path: '/',
    ...(config.cookieDomain ? { domain: config.cookieDomain } : {})
  });
}

async function createSession(userId: string, res: Response) {
  const token = newOpaqueToken();
  const expiresAt = new Date(Date.now() + config.sessionTtlHours * 60 * 60 * 1000);
  await prisma.session.create({ data: { userId, tokenHash: hashToken(token), expiresAt } });
  setSessionCookie(res, token, expiresAt);
}

async function audit(actorId: string, action: string, recordType: string, recordId: string, tx: Prisma.TransactionClient = prisma) {
  await tx.adminActivityLog.create({ data: { actorId, action, recordType, recordId } });
}

async function mailVerification(email: string): Promise<void> {
  if (!hasMailConfiguration) throw new HttpError(503, 'Account registration requires configured email delivery.');
  const token = newOpaqueToken();
  await prisma.emailVerificationToken.deleteMany({ where: { email } });
  await prisma.emailVerificationToken.create({
    data: { email, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) }
  });
  try {
    await sendVerificationEmail(email, token);
  } catch {
    await prisma.emailVerificationToken.deleteMany({ where: { email } });
    throw new HttpError(503, 'Verification email could not be delivered. Please try again later.');
  }
}

const healthCheck = asyncRoute(async (_req, res) => {
  await prisma.$queryRaw`SELECT 1`;
  res.json({ status: 'ok' });
});
app.get(['/health', '/api/health'], healthCheck);

app.get('/api/whatsapp/webhook', webhookLimiter, (req, res, next) => {
  if (!hasWhatsAppConfiguration) return next(new HttpError(404, 'Endpoint not found.'));
  const mode = typeof req.query['hub.mode'] === 'string' ? req.query['hub.mode'] : undefined;
  const token = typeof req.query['hub.verify_token'] === 'string' ? req.query['hub.verify_token'] : undefined;
  const challenge = typeof req.query['hub.challenge'] === 'string' ? req.query['hub.challenge'] : undefined;
  if (!verifyWhatsAppWebhookChallenge(mode, token) || !challenge) {
    return next(new HttpError(403, 'Webhook verification failed.'));
  }
  res.type('text/plain').send(challenge);
});

app.post('/api/whatsapp/webhook', webhookLimiter, asyncRoute(async (req, res) => {
  if (!hasWhatsAppConfiguration) throw new HttpError(404, 'Endpoint not found.');
  if (!verifyWhatsAppWebhookSignature((req as RawBodyRequest).rawBody, req.get('x-hub-signature-256'))) {
    throw new HttpError(401, 'Webhook signature is invalid.');
  }
  await processWhatsAppWebhook(req.body);
  res.status(200).json({ received: true });
}));

app.get('/api/auth/me', asyncRoute(async (req, res) => {
  if (!req.auth) throw new HttpError(401, 'Sign in is required.');
  const user = await prisma.user.findUnique({ where: { id: req.auth.userId } });
  if (!user || !user.emailVerified) throw new HttpError(401, 'Sign in is required.');
  res.json({ user: safeUser(user) });
}));

app.post('/api/auth/register', authLimiter, asyncRoute(async (req, res) => {
  const body = profileSchema.extend({ password: passwordSchema }).parse(req.body);
  if (!hasMailConfiguration) throw new HttpError(503, 'Account registration is unavailable until email delivery is configured.');
  const existing = await prisma.user.findUnique({ where: { email: body.email } });
  if (existing?.emailVerified) throw new HttpError(409, 'An account already exists for that email address.');

  if (existing) {
    const passwordHash = await argon2.hash(body.password, { type: argon2.argon2id });
    await prisma.user.update({
      where: { id: existing.id },
      data: { name: body.name, phone: body.phone, passwordHash }
    });
    await mailVerification(body.email);
    res.status(202).json({ verificationRequired: true });
    return;
  }

  const passwordHash = await argon2.hash(body.password, { type: argon2.argon2id });
  await prisma.user.create({
    data: { name: body.name, email: body.email, phone: body.phone, passwordHash, role: UserRole.CUSTOMER }
  });
  try {
    await mailVerification(body.email);
  } catch (error) {
    await prisma.user.deleteMany({ where: { email: body.email, emailVerified: false } });
    throw error;
  }
  res.status(202).json({ verificationRequired: true });
}));

app.post('/api/auth/verify-email', authLimiter, asyncRoute(async (req, res) => {
  const { token } = z.object({ token: z.string().min(32).max(200) }).parse(req.body);
  const tokenHash = hashToken(token);
  const verification = await prisma.emailVerificationToken.findUnique({ where: { tokenHash } });
  if (!verification || verification.expiresAt <= new Date()) throw new HttpError(400, 'This verification link is invalid or expired.');
  await prisma.$transaction(async (tx) => {
    const consumed = await tx.emailVerificationToken.deleteMany({
      where: { id: verification.id, tokenHash, expiresAt: { gt: new Date() } }
    });
    if (consumed.count !== 1) throw new HttpError(400, 'This verification link is invalid or expired.');
    const updated = await tx.user.updateMany({ where: { email: verification.email }, data: { emailVerified: true } });
    if (updated.count !== 1) throw new HttpError(400, 'This verification link is invalid or expired.');
  });
  res.json({ verified: true });
}));

app.post('/api/auth/resend-verification', resendVerificationLimiter, asyncRoute(async (req, res) => {
  const { email } = z.object({ email: emailSchema }).parse(req.body);
  if (!hasMailConfiguration) throw new HttpError(503, 'Email delivery is not configured. Please try again later.');
  const user = await prisma.user.findUnique({ where: { email }, select: { emailVerified: true } });
  if (user && !user.emailVerified) await mailVerification(email);
  res.status(202).json({ message: 'If this account needs verification, follow the instructions if they arrive.' });
}));

app.post('/api/auth/login', authLimiter, asyncRoute(async (req, res) => {
  const body = z.object({ email: emailSchema, password: z.string().min(1).max(128) }).parse(req.body);
  const user = await prisma.user.findUnique({ where: { email: body.email } });
  if (!user || !user.emailVerified || !(await argon2.verify(user.passwordHash, body.password))) {
    throw new HttpError(401, 'Email or password is incorrect.');
  }
  await createSession(user.id, res);
  res.json({ user: safeUser(user) });
}));

app.post('/api/admin/auth/login', authLimiter, asyncRoute(async (req, res) => {
  const body = z.object({ email: emailSchema, password: z.string().min(1).max(128) }).parse(req.body);
  const user = await prisma.user.findUnique({ where: { email: body.email } });
  if (!user || user.role !== UserRole.ADMIN || !user.emailVerified || !(await argon2.verify(user.passwordHash, body.password))) {
    throw new HttpError(401, 'Email or password is incorrect.');
  }
  const token = newOpaqueToken();
  const expiresAt = new Date(Date.now() + config.sessionTtlHours * 60 * 60 * 1000);
  await prisma.$transaction(async (tx) => {
    await tx.session.create({ data: { userId: user.id, tokenHash: hashToken(token), expiresAt } });
    await audit(user.id, 'ADMIN_LOGIN', 'User', user.id, tx);
  });
  setSessionCookie(res, token, expiresAt);
  res.json({ user: safeUser(user) });
}));

app.post('/api/auth/logout', asyncRoute(async (req, res) => {
  const token = readCookie(req, config.cookieName);
  if (token) await prisma.session.deleteMany({ where: { tokenHash: hashToken(token) } });
  res.clearCookie(config.cookieName, {
    httpOnly: true,
    secure: config.secureCookies,
    sameSite: config.cookieSameSite,
    path: '/',
    ...(config.cookieDomain ? { domain: config.cookieDomain } : {})
  });
  res.status(204).end();
}));

app.post('/api/auth/forgot-password', recoveryLimiter, asyncRoute(async (req, res) => {
  const { email } = z.object({ email: emailSchema }).parse(req.body);
  const genericResponse = { message: 'If this account is eligible, follow the reset instructions if they arrive.' };
  const user = await prisma.user.findUnique({ where: { email } });
  if (user?.emailVerified && hasMailConfiguration) {
    const token = newOpaqueToken();
    await prisma.passwordResetToken.deleteMany({ where: { userId: user.id } });
    const reset = await prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 30 * 60 * 1000) }
    });
    try {
      await sendPasswordResetEmail(user.email, token);
    } catch {
      await prisma.passwordResetToken.deleteMany({ where: { id: reset.id } });
    }
  }
  res.json(genericResponse);
}));

app.post('/api/auth/reset-password', recoveryLimiter, asyncRoute(async (req, res) => {
  const { token, password } = z.object({ token: z.string().min(32).max(200), password: passwordSchema }).parse(req.body);
  const tokenHash = hashToken(token);
  const reset = await prisma.passwordResetToken.findUnique({ where: { tokenHash } });
  if (!reset || reset.expiresAt <= new Date()) throw new HttpError(400, 'This password reset link is invalid or expired.');
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
  await prisma.$transaction(async (tx) => {
    const consumed = await tx.passwordResetToken.deleteMany({
      where: { id: reset.id, tokenHash, expiresAt: { gt: new Date() } }
    });
    if (consumed.count !== 1) throw new HttpError(400, 'This password reset link is invalid or expired.');
    await tx.user.update({ where: { id: reset.userId }, data: { passwordHash } });
    await tx.passwordResetToken.deleteMany({ where: { userId: reset.userId } });
    await tx.session.deleteMany({ where: { userId: reset.userId } });
  });
  res.json({ reset: true });
}));

app.get('/api/seats', asyncRoute(async (_req, res) => {
  const [trip, settings] = await Promise.all([getFirstTrip(), getAdminSettings()]);
  const now = new Date();
  await prisma.seatLock.deleteMany({ where: { tripId: trip.id, expiresAt: { lte: now } } });
  const seats = await prisma.seat.findMany({
    where: { tripId: trip.id },
    include: {
      locks: { where: { expiresAt: { gt: now } }, select: { expiresAt: true } },
      assignments: { select: { booking: { select: { status: true } } } }
    },
    orderBy: { number: 'asc' }
  });
  res.json({
    bookingOpen: trip.bookingOpen && settings.bookingsEnabled && !settings.maintenanceMode,
    announcement: settings.announcementMessage || trip.announcement || '',
    cancellationPolicy: settings.cancellationPolicy,
    contactEmail: settings.contactEmail,
    contactPhone: settings.contactPhone,
    maxPassengersPerBooking: settings.maxPassengersPerBooking,
    seatLockMinutes: settings.seatLockMinutes,
    seats: seats.map((seat) => ({
    id: seat.number,
    number: seat.number,
    row: seat.number >= 17 ? 5 : Math.ceil(seat.number / 4),
    side: seat.number >= 17
      ? seat.number < 19 ? 'left' : seat.number === 19 ? 'center' : 'right'
      : (seat.number - 1) % 4 < 2 ? 'left' : 'right',
    type: seat.number >= 17
      ? seat.number === 19 ? 'center' : 'rear'
      : (seat.number - 1) % 4 === 0 || (seat.number - 1) % 4 === 3 ? 'window' : 'aisle',
    status: seat.assignments.length ? 'booked' : !seat.enabled ? 'unavailable' : seat.locks.length ? 'locked' : 'available',
    ...(seat.locks[0] ? { lockedUntil: seat.locks[0].expiresAt.getTime() } : {})
    }))
  });
}));

app.post('/api/seats/lock', bookingLimiter, asyncRoute(async (req, res) => {
  const user = requiredCustomer(req);
  const { seatNumber } = z.object({ seatNumber: z.number().int().min(1).max(21) }).parse(req.body);
  const settings = await getAdminSettings();
  if (settings.maintenanceMode || !settings.bookingsEnabled) throw new HttpError(503, 'Booking is currently unavailable.');
  const trip = await getActiveTrip();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + settings.seatLockMinutes * 60 * 1000);
  try {
    await prisma.$transaction(async (tx) => {
      await tx.seatLock.deleteMany({ where: { tripId: trip.id, expiresAt: { lte: now } } });
      const seat = await tx.seat.findUnique({ where: { tripId_number: { tripId: trip.id, number: seatNumber } } });
      if (!seat) throw new HttpError(404, 'Seat was not found.');
      if (!seat.enabled) throw new HttpError(409, 'This seat is unavailable.');
      const assignment = await tx.seatReservation.findUnique({ where: { tripId_seatId: { tripId: trip.id, seatId: seat.id } } });
      if (assignment) throw new HttpError(409, 'This seat has already been requested or booked.');
      const lock = await tx.seatLock.findUnique({ where: { tripId_seatId: { tripId: trip.id, seatId: seat.id } } });
      if (lock && lock.userId !== user.userId && lock.expiresAt > now) {
        throw new HttpError(409, 'This seat is temporarily held by another traveller.');
      }
      const alreadyHeld = lock?.userId === user.userId && lock.expiresAt > now;
      if (!alreadyHeld) {
        const heldCount = await tx.seatLock.count({ where: { tripId: trip.id, userId: user.userId, expiresAt: { gt: now } } });
        if (heldCount >= settings.maxPassengersPerBooking) {
          throw new HttpError(409, `A booking can include at most ${settings.maxPassengersPerBooking} passenger${settings.maxPassengersPerBooking === 1 ? '' : 's'}.`);
        }
      }
      if (lock) {
        await tx.seatLock.update({ where: { id: lock.id }, data: { userId: user.userId, expiresAt } });
      } else {
        await tx.seatLock.create({ data: { tripId: trip.id, seatId: seat.id, userId: user.userId, expiresAt } });
      }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new HttpError(409, 'This seat is temporarily held by another traveller.');
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') throw new HttpError(409, 'Seat availability changed. Please try again.');
    throw error;
  }
  res.json({ locked: true, expiresAt });
}));

app.delete('/api/seats/lock', asyncRoute(async (req, res) => {
  const user = requiredCustomer(req);
  const { seatNumber } = z.object({ seatNumber: z.number().int().min(1).max(21) }).parse(req.body);
  const trip = await getFirstTrip();
  const seat = await prisma.seat.findUnique({ where: { tripId_number: { tripId: trip.id, number: seatNumber } } });
  if (seat) await prisma.seatLock.deleteMany({ where: { tripId: trip.id, seatId: seat.id, userId: user.userId } });
  res.status(204).end();
}));

function buildWhatsAppLink(phone: string, message: string): string | null {
  const digits = phone.replace(/\D/g, '');
  if (!digits) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

async function getAdminPhone(): Promise<string> {
  const setting = await prisma.appSetting.findUnique({ where: { key: 'whatsappPhone' }, select: { value: true } });
  return setting?.value || config.adminPhone;
}

app.post('/api/bookings', bookingLimiter, asyncRoute(async (req, res) => {
  const user = requiredCustomer(req);
  const body = z.object({
    seats: z.array(z.number().int().min(1).max(21)).min(1).max(21),
    passengers: z.array(passengerSchema).min(1).max(21),
    whatsappConsent: z.boolean().optional().default(false),
    idempotencyKey: z.string().min(16).max(100)
  }).parse(req.body);
  if (new Set(body.seats).size !== body.seats.length || new Set(body.passengers.map((p) => p.seatNumber)).size !== body.passengers.length) {
    throw new HttpError(400, 'Each passenger must have a unique seat.');
  }
  if (body.seats.length !== body.passengers.length || body.seats.some((seat) => !body.passengers.some((p) => p.seatNumber === seat))) {
    throw new HttpError(400, 'Provide one passenger record for every selected seat.');
  }

  const existing = await prisma.booking.findUnique({
    where: { userId_idempotencyKey: { userId: user.userId, idempotencyKey: body.idempotencyKey } },
    select: { id: true, reference: true }
  });
  if (existing) {
    res.status(200).json({ booking: existing });
    return;
  }

  const settings = await getAdminSettings();
  if (settings.maintenanceMode || !settings.bookingsEnabled) throw new HttpError(503, 'Booking is currently unavailable.');
  if (body.seats.length > settings.maxPassengersPerBooking) {
    throw new HttpError(400, `A booking can include at most ${settings.maxPassengersPerBooking} passenger${settings.maxPassengersPerBooking === 1 ? '' : 's'}.`);
  }

  if (body.whatsappConsent) {
    const account = await prisma.user.findUnique({ where: { id: user.userId }, select: { phone: true } });
    if (!account || !/^\+[1-9]\d{6,14}$/.test(account.phone)) {
      throw new HttpError(400, 'Use an international-format account mobile number to opt in to WhatsApp updates.');
    }
  }

  const trip = await getActiveTrip();
  if (body.seats.length > trip.capacity) throw new HttpError(400, 'The passenger count exceeds this trip capacity.');
  if (new Set(body.passengers.map((passenger) => passenger.email)).size !== body.passengers.length) {
    throw new HttpError(400, 'Each passenger must have a unique email address.');
  }
  let booking: { id: string; reference: string };
  try {
    booking = await prisma.$transaction(async (tx) => {
      const current = new Date();
      const seatRecords = await tx.seat.findMany({ where: { tripId: trip.id, number: { in: body.seats } } });
      if (seatRecords.length !== body.seats.length) throw new HttpError(400, 'One or more selected seats do not exist.');
      if (seatRecords.some((seat) => !seat.enabled)) throw new HttpError(409, 'One or more selected seats are unavailable.');
      const ids = seatRecords.map((seat) => seat.id);
      const locks = await tx.seatLock.findMany({
        where: { tripId: trip.id, seatId: { in: ids }, userId: user.userId, expiresAt: { gt: current } }
      });
      if (locks.length !== ids.length) throw new HttpError(409, 'One or more seat holds expired. Please choose your seats again.');
      const allocations = await tx.seatReservation.findMany({ where: { tripId: trip.id, seatId: { in: ids } } });
      if (allocations.length) throw new HttpError(409, 'One or more seats are no longer available.');
      const activePassengerBooking = await tx.bookingPassenger.findFirst({
        where: {
          email: { in: body.passengers.map((passenger) => passenger.email) },
          booking: {
            tripId: trip.id,
            status: { in: [BookingStatus.PENDING, BookingStatus.UNDER_REVIEW, BookingStatus.CONFIRMED] }
          }
        },
        select: { id: true }
      });
      if (activePassengerBooking) {
        throw new HttpError(409, 'A passenger in this request already has an active booking for this trip.');
      }
      const created = await tx.booking.create({
        data: {
          reference: bookingReference(), userId: user.userId, tripId: trip.id,
          idempotencyKey: body.idempotencyKey, status: BookingStatus.PENDING,
          whatsappConsentAt: body.whatsappConsent ? current : null,
          payment: { create: { status: PaymentStatus.PENDING } }
        },
        select: { id: true, reference: true }
      });
      const passengerBySeat = new Map(body.passengers.map((passenger) => [passenger.seatNumber, passenger]));
      await tx.bookingPassenger.createMany({
        data: seatRecords.map((seat) => {
          const passenger = passengerBySeat.get(seat.number);
          if (!passenger) throw new HttpError(400, 'Every requested seat must have passenger details.');
          return {
            bookingId: created.id, seatId: seat.id, name: passenger.fullName, email: passenger.email,
            phone: passenger.phone, address: passenger.address, emergencyName: passenger.emergencyName,
            emergencyPhone: passenger.emergencyPhone,
            ...encryptedAadhaar(passenger.aadhaarNumber)
          };
        })
      });
      const reservationResult = await tx.seatReservation.createMany({
        data: seatRecords.map((seat) => ({ tripId: trip.id, seatId: seat.id, bookingId: created.id })),
        skipDuplicates: true
      });
      if (reservationResult.count !== body.seats.length) throw new HttpError(409, 'A seat was requested by another traveller. Please reload availability.');
      await tx.seatLock.deleteMany({ where: { tripId: trip.id, seatId: { in: ids }, userId: user.userId } });
      await enqueueWhatsAppNotification(tx, {
        bookingId: created.id,
        recipientType: WhatsAppRecipientType.ADMIN,
        event: WhatsAppNotificationEvent.BOOKING_REQUESTED,
        eventValue: BookingStatus.PENDING,
        dedupeKey: `booking:${created.id}:requested`
      });
      return created;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const duplicate = await prisma.booking.findUnique({
        where: { userId_idempotencyKey: { userId: user.userId, idempotencyKey: body.idempotencyKey } },
        select: { id: true, reference: true }
      });
      if (duplicate) {
        res.status(200).json({ booking: duplicate });
        return;
      }
      throw new HttpError(409, 'A selected seat is no longer available.');
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
      throw new HttpError(409, 'Another booking changed seat availability. Please retry.');
    }
    throw error;
  }

  const bookingWithDetails = await prisma.booking.findUniqueOrThrow({
    where: { id: booking.id },
    include: { passengers: { include: { seat: true } }, user: { select: { name: true, phone: true } } }
  });
  const message = [
    'MK JOURNEYS booking request',
    `Reference: ${booking.reference}`,
    `Customer: ${bookingWithDetails.user.name}`,
    `Phone: ${bookingWithDetails.user.phone}`,
    `Seats: ${bookingWithDetails.passengers.map((passenger) => passenger.seat.number).sort((a,b) => a-b).join(', ')}`,
    `Passenger count: ${bookingWithDetails.passengers.length}`,
    'Status: PENDING'
  ].join('\n');
  const whatsappUrl = buildWhatsAppLink(await getAdminPhone(), message);
  res.status(201).json({ booking, status: 'PENDING', whatsappUrl });
}));

app.get('/api/bookings/my-bookings', asyncRoute(async (req, res) => {
  const user = requiredUser(req);
  const bookings = await prisma.booking.findMany({
    where: { userId: user.userId },
    include: {
      passengers: { include: { seat: { select: { number: true } } } },
      payment: { select: { status: true } },
      ticket: { select: { id: true, revokedAt: true } }
    },
    orderBy: { createdAt: 'desc' },
    take: 100
  });
  res.json({ bookings: bookings.map((booking) => ({
    id: booking.id, reference: booking.reference, status: booking.status, createdAt: booking.createdAt,
    ticketAvailable: booking.status === BookingStatus.CONFIRMED && booking.payment?.status === PaymentStatus.VERIFIED && Boolean(booking.ticket && !booking.ticket.revokedAt),
    seats: booking.passengers.map((passenger) => passenger.seat.number).sort((a,b) => a-b)
  })) });
}));

app.get('/api/bookings/:reference', asyncRoute(async (req, res) => {
  const user = requiredUser(req);
  const booking = await prisma.booking.findUnique({
    where: { reference: req.params.reference },
    include: {
      passengers: { include: { seat: { select: { number: true } } } },
      payment: { select: { status: true } },
      ticket: { select: { id: true, revokedAt: true } }
    }
  });
  if (!booking || (booking.userId !== user.userId && user.role !== UserRole.ADMIN)) throw new HttpError(404, 'Booking was not found.');
  res.json({ booking: {
    id: booking.id, reference: booking.reference, status: booking.status, createdAt: booking.createdAt,
    ticketAvailable: booking.status === BookingStatus.CONFIRMED && booking.payment?.status === PaymentStatus.VERIFIED && Boolean(booking.ticket && !booking.ticket.revokedAt),
    seats: booking.passengers.map((passenger) => passenger.seat.number).sort((a,b) => a-b)
  } });
}));

app.post('/api/bookings/:reference/cancel', asyncRoute(async (req, res) => {
  const user = requiredUser(req);
  const booking = await prisma.booking.findUnique({ where: { reference: req.params.reference } });
  if (!booking || booking.userId !== user.userId) throw new HttpError(404, 'Booking was not found.');
  if (!(await getAdminSettings()).allowCancellationRequests) throw new HttpError(403, 'Cancellation requests are currently unavailable.');
  if (!['PENDING', 'UNDER_REVIEW', 'CONFIRMED'].includes(booking.status)) throw new HttpError(409, 'This booking can no longer be cancelled.');
  const updated = await prisma.$transaction(async (tx) => {
    const changed = await tx.booking.update({
      where: { id: booking.id },
      data: { status: BookingStatus.CANCELLATION_REQUESTED }
    });
    if (booking.whatsappConsentAt) {
      await enqueueWhatsAppNotification(tx, {
        bookingId: booking.id,
        recipientType: WhatsAppRecipientType.CUSTOMER,
        recipientUserId: booking.userId,
        event: WhatsAppNotificationEvent.BOOKING_STATUS,
        eventValue: BookingStatus.CANCELLATION_REQUESTED,
        dedupeKey: `booking:${booking.id}:status:${changed.updatedAt.getTime()}`
      });
    }
    return changed;
  });
  res.json({ booking: { reference: updated.reference, status: updated.status } });
}));

app.get('/api/profile', asyncRoute(async (req, res) => {
  const user = requiredUser(req);
  const profile = await prisma.user.findUnique({ where: { id: user.userId }, select: { id: true, name: true, email: true, phone: true } });
  if (!profile) throw new HttpError(404, 'Profile was not found.');
  res.json({ profile });
}));

app.put('/api/profile', asyncRoute(async (req, res) => {
  const user = requiredUser(req);
  const body = profileSchema.pick({ name: true, phone: true }).parse(req.body);
  const updated = user.role === UserRole.ADMIN
    ? await prisma.$transaction(async (tx) => {
      const profile = await tx.user.update({ where: { id: user.userId }, data: body, select: { id: true, name: true, email: true, phone: true } });
      await audit(user.userId, 'ADMIN_PROFILE_UPDATED', 'User', user.userId, tx);
      return profile;
    })
    : await prisma.user.update({ where: { id: user.userId }, data: body, select: { id: true, name: true, email: true, phone: true } });
  res.json({ profile: updated });
}));

app.get('/api/tickets/verify/:token', asyncRoute(async (req, res) => {
  const token = z.string().min(32).max(200).parse(req.params.token);
  const tokenRecord = await prisma.ticketVerificationToken.findUnique({
    where: { tokenHash: hashToken(token) },
    include: {
      ticket: {
        include: {
          booking: {
            include: {
              passengers: {
                include: { seat: { select: { number: true } } }
              },
              payment: { select: { status: true } }
            }
          }
        }
      }
    }
  });
  if (
    !tokenRecord ||
    (tokenRecord.expiresAt && tokenRecord.expiresAt <= new Date()) ||
    tokenRecord.createdAt < tokenRecord.ticket.issuedAt ||
    tokenRecord.ticket.revokedAt ||
    tokenRecord.ticket.booking.status !== BookingStatus.CONFIRMED ||
    tokenRecord.ticket.booking.payment?.status !== PaymentStatus.VERIFIED
  ) throw new HttpError(404, 'Ticket is invalid, revoked, cancelled, or no longer valid.');
  res.json({
    valid: true,
    reference: tokenRecord.ticket.booking.reference,
    ticketId: tokenRecord.ticket.id,
    status: 'CONFIRMED',
    paymentStatus: 'Payment Verified',
    bookedAt: formatTicketDateTime(tokenRecord.ticket.booking.createdAt),
    passengers: tokenRecord.ticket.booking.passengers
      .map((passenger) => ({ name: passenger.name, seatNumber: passenger.seat.number }))
      .sort((left, right) => left.seatNumber - right.seatNumber),
    seats: tokenRecord.ticket.booking.passengers.map((passenger) => passenger.seat.number).sort((a,b) => a-b)
  });
}));

const adminTicketScanInput = z.object({
  token: z.string().trim().min(1).max(200).optional(),
  reference: z.string().trim().min(1).max(20).optional()
}).strict().refine((value) => Boolean(value.token) !== Boolean(value.reference));
const adminTicketScanStatuses = [
  'VALID',
  'PAYMENT_PENDING',
  'BOOKING_PENDING',
  'CANCELLED',
  'REVOKED',
  'INVALID_QR_CODE',
  'EXPIRED_TOKEN'
] as const;
type AdminTicketScanStatus = typeof adminTicketScanStatuses[number];
const cancelledTicketBookingStatuses: BookingStatus[] = [
  BookingStatus.CANCELLED,
  BookingStatus.REJECTED,
  BookingStatus.REFUND_PENDING,
  BookingStatus.REFUNDED
];
const pendingTicketBookingStatuses: BookingStatus[] = [
  BookingStatus.PENDING,
  BookingStatus.UNDER_REVIEW,
  BookingStatus.CANCELLATION_REQUESTED
];

app.post('/api/admin/tickets/verify', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const parsedInput = adminTicketScanInput.safeParse(req.body);
  if (!parsedInput.success) {
    await audit(admin.userId, 'TICKET_SCAN_INVALID_QR_CODE', 'TicketScan', 'UNKNOWN');
    res.json({ result: 'INVALID_QR_CODE' satisfies AdminTicketScanStatus, scanTimestamp: new Date().toISOString(), booking: null, previousScan: null });
    return;
  }

  const input = parsedInput.data;
  const scannedToken = input.token;
  const isTokenLookup = typeof scannedToken === 'string';
  const scanBookingSelect = {
    reference: true,
    status: true,
    createdAt: true,
    passengers: {
      select: {
        name: true,
        email: true,
        phone: true,
        address: true,
        emergencyName: true,
        emergencyPhone: true,
        seat: { select: { number: true } }
      }
    },
    payment: { select: { status: true, verifiedAt: true } }
  } satisfies Prisma.BookingSelect;
  const tokenRecord = scannedToken
    ? await prisma.ticketVerificationToken.findUnique({
      where: { tokenHash: hashToken(scannedToken) },
      select: {
        createdAt: true,
        expiresAt: true,
        ticket: {
          select: {
            id: true,
            issuedAt: true,
            revokedAt: true,
            booking: { select: scanBookingSelect }
          }
        }
      }
    })
    : null;
  const reference = input.reference?.toUpperCase();
  const validReference = reference ? /^MK-[A-Z0-9]{6,20}$/.test(reference) : false;
  const referenceBooking = !isTokenLookup && reference && validReference
    ? await prisma.booking.findUnique({
      where: { reference },
      select: {
        ...scanBookingSelect,
        ticket: { select: { id: true, issuedAt: true, revokedAt: true } }
      }
    })
    : null;
  const booking = tokenRecord?.ticket.booking ?? referenceBooking ?? null;
  const ticket = tokenRecord?.ticket ?? referenceBooking?.ticket ?? null;
  const now = new Date();
  let result: AdminTicketScanStatus;

  if (!booking || (isTokenLookup && !tokenRecord)) {
    result = 'INVALID_QR_CODE';
  } else if (cancelledTicketBookingStatuses.includes(booking.status)) {
    result = 'CANCELLED';
  } else if (ticket?.revokedAt) {
    result = 'REVOKED';
  } else if (tokenRecord?.expiresAt && tokenRecord.expiresAt <= now) {
    result = 'EXPIRED_TOKEN';
  } else if (ticket && ticket.issuedAt > now) {
    result = 'INVALID_QR_CODE';
  } else if (tokenRecord && ticket && tokenRecord.createdAt < ticket.issuedAt) {
    result = 'INVALID_QR_CODE';
  } else if (pendingTicketBookingStatuses.includes(booking.status) || !ticket) {
    result = 'BOOKING_PENDING';
  } else if (!booking.payment || booking.payment.status !== PaymentStatus.VERIFIED) {
    result = 'PAYMENT_PENDING';
  } else {
    result = 'VALID';
  }

  const scanRecordId = booking?.reference || 'UNKNOWN';
  const previousScan = booking
    ? await prisma.adminActivityLog.findFirst({
      where: { recordType: 'TicketScan', recordId: booking.reference },
      orderBy: { createdAt: 'desc' },
      select: { action: true, createdAt: true, actor: { select: { name: true } } }
    })
    : null;
  await audit(admin.userId, `TICKET_SCAN_${result}`, 'TicketScan', scanRecordId);

  res.setHeader('Cache-Control', 'no-store');
  res.json({
    result,
    scanTimestamp: now.toISOString(),
    previousScan: previousScan ? {
      result: previousScan.action.replace(/^TICKET_SCAN_/, ''),
      scannedAt: previousScan.createdAt,
      administrator: previousScan.actor.name
    } : null,
    booking: booking ? {
      reference: booking.reference,
      ticketId: ticket?.id ?? null,
      bookingStatus: booking.status,
      bookingDate: booking.createdAt,
      passengers: booking.passengers
        .map((passenger) => ({
          fullName: passenger.name,
          email: passenger.email,
          phone: passenger.phone,
          address: passenger.address,
          emergencyContactName: passenger.emergencyName,
          emergencyContactNumber: passenger.emergencyPhone,
          seatNumber: passenger.seat.number
        }))
        .sort((left, right) => left.seatNumber - right.seatNumber),
      payment: {
        status: booking.payment?.status ?? PaymentStatus.PENDING,
        verifiedAt: booking.payment?.verifiedAt ?? null
      },
      ticket: ticket ? {
        issuedAt: ticket.issuedAt,
        revokedAt: ticket.revokedAt,
        valid: result === 'VALID'
      } : null
    } : null
  });
}));

async function loadIssuedTicket(req: Request, reference: string) {
  const user = requiredUser(req);
  const booking = await prisma.booking.findUnique({
    where: { reference },
    include: { passengers: { include: { seat: { select: { number: true } } } }, ticket: true, payment: true }
  });
  if (!booking || booking.reference !== reference || (booking.userId !== user.userId && user.role !== UserRole.ADMIN)) throw new HttpError(404, 'Ticket was not found.');
  if (booking.status !== BookingStatus.CONFIRMED) throw new HttpError(409, 'A ticket is available only after booking confirmation and payment verification.');
  const payment = booking.payment;
  if (!payment || payment.status !== PaymentStatus.VERIFIED) throw new HttpError(409, 'A ticket is available only after booking confirmation and payment verification.');
  const ticket = booking.ticket;
  if (!ticket || ticket.revokedAt) throw new HttpError(409, 'A ticket is available only after booking confirmation and payment verification.');
  return { ...booking, ticket, payment };
}

async function createTicketHtml(booking: Awaited<ReturnType<typeof loadIssuedTicket>>): Promise<string> {
  const settings = await getAdminSettings();
  const rawToken = newOpaqueToken();
  await prisma.ticketVerificationToken.create({
    data: { ticketId: booking.ticket.id, tokenHash: hashToken(rawToken) }
  });
  const verificationUrl = safePublicUrl(`/tickets/verify/${encodeURIComponent(rawToken)}`);
  const qrDataUrl = await QRCode.toDataURL(verificationUrl, {
    margin: 2,
    width: 512,
    errorCorrectionLevel: 'H',
    color: { dark: '#111111', light: '#ffffff' }
  });
  return renderTicketHtml({
    reference: booking.reference,
    ticketId: booking.ticket.id,
    companyName: settings.companyName,
    websiteName: settings.websiteName,
    logoDataUrl: settings.logoDataUrl || await getDefaultTicketLogoDataUrl(),
    passengers: booking.passengers
      .map((passenger) => ({ name: passenger.name, seatNumber: passenger.seat.number }))
      .sort((left, right) => left.seatNumber - right.seatNumber),
    bookedAt: booking.createdAt,
    paymentStatus: booking.payment.status === PaymentStatus.VERIFIED ? 'PAYMENT VERIFIED' : 'PAYMENT PENDING',
    ticketFooter: settings.ticketFooter,
    supportContact: [settings.contactPhone, settings.contactEmail].filter(Boolean).join(' · '),
    qrDataUrl,
    verificationUrl,
    downloadUrl: `/api/tickets/${encodeURIComponent(booking.reference)}/download`
  });
}

app.get('/api/tickets/:reference/preview', asyncRoute(async (req, res) => {
  const booking = await loadIssuedTicket(req, req.params.reference);
  const html = await createTicketHtml(booking);
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(html);
}));

app.get('/api/tickets/:reference/download', asyncRoute(async (req, res) => {
  const booking = await loadIssuedTicket(req, req.params.reference);
  const html = await createTicketHtml(booking);
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();

    await page.setContent(html, { waitUntil: 'load' });
    await page.waitForFunction(
      () => Array.from(document.images).every((image) => image.complete && image.naturalWidth > 0),
      { timeout: 10_000 }
    );
    await page.emulateMediaType('print');

    const pdf = await page.pdf({
      preferCSSPageSize: true,
      printBackground: true,
      margin: {
        top: 0,
        right: 0,
        bottom: 0,
        left: 0
      }
    });
    const filenameReference = booking.reference.replace(/[^A-Z0-9-]/gi, '');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="mk-ticket-${filenameReference}.pdf"`);
    res.send(Buffer.from(pdf));
  } finally {
    await browser.close();
  }
}));

app.get('/api/admin/dashboard', adminOnly, asyncRoute(async (_req, res) => {
  const trip = await getFirstTrip();
  const now = new Date();
  const [totalBookings, pendingBookings, confirmedBookings, cancelledBookings, allocatedSeats, locks, availableSeats, unavailableSeats] = await Promise.all([
    prisma.booking.count({ where: { tripId: trip.id } }),
    prisma.booking.count({ where: { tripId: trip.id, status: { in: [BookingStatus.PENDING, BookingStatus.UNDER_REVIEW, BookingStatus.CANCELLATION_REQUESTED] } } }),
    prisma.booking.count({ where: { tripId: trip.id, status: BookingStatus.CONFIRMED } }),
    prisma.booking.count({ where: { tripId: trip.id, status: BookingStatus.CANCELLED } }),
    prisma.seatReservation.count({ where: { tripId: trip.id } }),
    prisma.seatLock.count({ where: { tripId: trip.id, expiresAt: { gt: now } } }),
    prisma.seat.count({
      where: {
        tripId: trip.id,
        enabled: true,
        assignments: { none: {} },
        locks: { none: { expiresAt: { gt: now } } }
      }
    }),
    prisma.seat.count({ where: { tripId: trip.id, enabled: false } })
  ]);
  const paymentCounts = await prisma.paymentRecord.groupBy({ by: ['status'], _count: { _all: true }, where: { booking: { tripId: trip.id } } });
  res.json({ dashboard: {
    totalBookings, pendingBookings, confirmedBookings, cancelledBookings, allocatedSeats, lockedSeats: locks, availableSeats, unavailableSeats,
    paymentSummary: Object.fromEntries(paymentCounts.map((item) => [item.status, item._count._all]))
  } });
}));

app.get('/api/admin/bookings', adminOnly, asyncRoute(async (req, res) => {
  const trip = await getFirstTrip();
  const { page, pageSize } = listPaginationSchema.parse(req.query);
  const where = { tripId: trip.id };
  const [bookings, total] = await Promise.all([
    prisma.booking.findMany({
      where,
      include: { user: { select: { name: true, phone: true } }, passengers: { include: { seat: { select: { number: true } } } }, payment: true },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize
    }),
    prisma.booking.count({ where })
  ]);
  const adminPhone = await getAdminPhone();
  res.json({ bookings: bookings.map((booking) => ({
    id: booking.id, reference: booking.reference, customerName: booking.user.name, customerPhone: booking.user.phone,
    seats: booking.passengers.map((passenger) => passenger.seat.number).sort((a,b) => a-b),
    passengerCount: booking.passengers.length, status: booking.status, paymentStatus: booking.payment?.status,
    createdAt: booking.createdAt,
    whatsAppUrl: buildWhatsAppLink(adminPhone, [
      'MK JOURNEYS booking request', `Reference: ${booking.reference}`, `Customer: ${booking.user.name}`,
      `Phone: ${booking.user.phone}`, `Seats: ${booking.passengers.map((p) => p.seat.number).sort((a,b) => a-b).join(', ')}`,
      `Passenger count: ${booking.passengers.length}`, `Status: ${booking.status}`
    ].join('\n'))
  })), page, pageSize, total });
}));

app.put('/api/admin/bookings/:id/status', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const { status } = z.object({ status: z.nativeEnum(BookingStatus) }).parse(req.body);
  const existing = await prisma.booking.findUnique({ where: { id: req.params.id } });
  if (!existing) throw new HttpError(404, 'Booking was not found.');
  const allowedTransitions: Record<BookingStatus, BookingStatus[]> = {
    PENDING: [BookingStatus.UNDER_REVIEW, BookingStatus.CONFIRMED, BookingStatus.REJECTED, BookingStatus.CANCELLED],
    UNDER_REVIEW: [BookingStatus.CONFIRMED, BookingStatus.REJECTED, BookingStatus.CANCELLED],
    CONFIRMED: [BookingStatus.CANCELLATION_REQUESTED, BookingStatus.CANCELLED, BookingStatus.REFUND_PENDING],
    CANCELLATION_REQUESTED: [BookingStatus.CONFIRMED, BookingStatus.CANCELLED, BookingStatus.REFUND_PENDING],
    REJECTED: [],
    CANCELLED: [BookingStatus.REFUND_PENDING],
    REFUND_PENDING: [BookingStatus.REFUNDED],
    REFUNDED: []
  };
  if (existing.status !== status && !allowedTransitions[existing.status].includes(status)) {
    throw new HttpError(409, `Cannot change booking status from ${existing.status} to ${status}.`);
  }
  const updated = await prisma.$transaction(async (tx) => {
    const booking = await tx.booking.update({ where: { id: existing.id }, data: { status } });
    let issuedTicket: { issuedAt: Date } | null = null;
    if (status === BookingStatus.CONFIRMED) {
      const payment = await tx.paymentRecord.findUnique({ where: { bookingId: booking.id }, select: { status: true } });
      if (payment?.status === PaymentStatus.VERIFIED) {
        const currentTicket = await tx.ticket.findUnique({ where: { bookingId: booking.id }, select: { revokedAt: true } });
        if (!currentTicket || currentTicket.revokedAt) {
          issuedTicket = await tx.ticket.upsert({
            where: { bookingId: booking.id },
            create: { bookingId: booking.id },
            update: { revokedAt: null, issuedAt: new Date() },
            select: { issuedAt: true }
          });
        }
      }
    } else if (
      status === BookingStatus.REJECTED ||
      status === BookingStatus.CANCELLED ||
      status === BookingStatus.REFUND_PENDING ||
      status === BookingStatus.REFUNDED
    ) {
      await tx.ticket.updateMany({ where: { bookingId: booking.id }, data: { revokedAt: new Date() } });
      await tx.seatReservation.deleteMany({ where: { bookingId: booking.id } });
    }
    if (existing.whatsappConsentAt && existing.status !== status) {
      await enqueueWhatsAppNotification(tx, {
        bookingId: booking.id,
        recipientType: WhatsAppRecipientType.CUSTOMER,
        recipientUserId: existing.userId,
        event: WhatsAppNotificationEvent.BOOKING_STATUS,
        eventValue: status,
        dedupeKey: `booking:${booking.id}:status:${booking.updatedAt.getTime()}`
      });
    }
    if (existing.whatsappConsentAt && issuedTicket) {
      await enqueueWhatsAppNotification(tx, {
        bookingId: booking.id,
        recipientType: WhatsAppRecipientType.CUSTOMER,
        recipientUserId: existing.userId,
        event: WhatsAppNotificationEvent.TICKET_ISSUED,
        eventValue: 'Ticket available',
        dedupeKey: `booking:${booking.id}:ticket:${issuedTicket.issuedAt.getTime()}`
      });
    }
    await audit(admin.userId, `BOOKING_${status}`, 'Booking', booking.id, tx);
    return booking;
  });
  const payment = await prisma.paymentRecord.findUnique({ where: { bookingId: updated.id }, select: { status: true } });
  const ticket = await prisma.ticket.findUnique({ where: { bookingId: updated.id }, select: { revokedAt: true } });
  res.json({
    booking: { id: updated.id, reference: updated.reference, status: updated.status },
    ticketAvailable: status === BookingStatus.CONFIRMED && payment?.status === PaymentStatus.VERIFIED && Boolean(ticket && !ticket.revokedAt)
  });
}));

app.get('/api/admin/passengers', adminOnly, asyncRoute(async (req, res) => {
  const { page, pageSize } = listPaginationSchema.parse(req.query);
  const { q } = z.object({ q: z.string().trim().max(100).optional() }).parse(req.query);
  const where = q ? {
    OR: [
      { name: { contains: q, mode: 'insensitive' as const } },
      { email: { contains: q, mode: 'insensitive' as const } },
      { phone: { contains: q } },
      { booking: { is: { reference: { contains: q, mode: 'insensitive' as const } } } }
    ]
  } : {};
  const [passengers, total] = await Promise.all([
    prisma.bookingPassenger.findMany({
      where,
      include: { seat: { select: { number: true } }, booking: { select: { reference: true, status: true, createdAt: true } } },
      orderBy: { booking: { createdAt: 'desc' } },
      skip: (page - 1) * pageSize,
      take: pageSize
    }),
    prisma.bookingPassenger.count({ where })
  ]);
  res.json({ passengers: passengers.map((passenger) => ({
    id: passenger.id, name: passenger.name, email: passenger.email, phone: passenger.phone,
    bookingReference: passenger.booking.reference, bookingStatus: passenger.booking.status,
    seatNumber: passenger.seat.number
  })), page, pageSize, total });
}));

app.get('/api/admin/seats', adminOnly, asyncRoute(async (_req, res) => {
  const trip = await getFirstTrip();
  const seats = await prisma.seat.findMany({
    where: { tripId: trip.id },
    include: { assignments: { include: { booking: { select: { reference: true, status: true } } } }, locks: { where: { expiresAt: { gt: new Date() } } } },
    orderBy: { number: 'asc' }
  });
  res.json({ seats: seats.map((seat) => ({
    number: seat.number,
    enabled: seat.enabled,
    status: seat.assignments.length ? seat.assignments[0].booking.status : !seat.enabled ? 'UNAVAILABLE' : seat.locks.length ? 'LOCKED' : 'AVAILABLE',
    bookingReference: seat.assignments[0]?.booking.reference || null,
    lockExpiresAt: seat.locks[0]?.expiresAt || null
  })) });
}));

app.put('/api/admin/seats/:number', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const number = z.coerce.number().int().min(1).max(21).parse(req.params.number);
  const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
  const trip = await getFirstTrip();
  let seat: { number: number; enabled: boolean };
  try {
    seat = await prisma.$transaction(async (tx) => {
      const current = await tx.seat.findUnique({ where: { tripId_number: { tripId: trip.id, number } } });
      if (!current) throw new HttpError(404, 'Seat was not found.');
      if (!enabled && current.enabled) {
        const now = new Date();
        const [assignment, lock] = await Promise.all([
          tx.seatReservation.findUnique({ where: { tripId_seatId: { tripId: trip.id, seatId: current.id } }, select: { id: true } }),
          tx.seatLock.findFirst({ where: { tripId: trip.id, seatId: current.id, expiresAt: { gt: now } }, select: { id: true } })
        ]);
        if (assignment) throw new HttpError(409, 'A seat with a booking request cannot be disabled.');
        if (lock) throw new HttpError(409, 'A temporarily held seat cannot be disabled.');
      }
      const updated = await tx.seat.update({ where: { id: current.id }, data: { enabled } });
      await audit(admin.userId, enabled ? 'SEAT_ENABLED' : 'SEAT_DISABLED', 'Seat', updated.id, tx);
      return updated;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') {
      throw new HttpError(409, 'Seat availability changed. Please refresh and try again.');
    }
    throw error;
  }
  res.json({ seat: { number: seat.number, enabled: seat.enabled, status: seat.enabled ? 'AVAILABLE' : 'UNAVAILABLE' } });
}));

app.get('/api/admin/payments', adminOnly, asyncRoute(async (req, res) => {
  const { page, pageSize } = listPaginationSchema.parse(req.query);
  const [payments, total] = await Promise.all([
    prisma.paymentRecord.findMany({
      include: { booking: { select: { reference: true, status: true } }, verifiedBy: { select: { name: true } } },
      orderBy: { booking: { createdAt: 'desc' } },
      skip: (page - 1) * pageSize,
      take: pageSize
    }),
    prisma.paymentRecord.count()
  ]);
  res.json({ payments: payments.map((payment) => ({
    bookingReference: payment.booking.reference, status: payment.status,
    verifiedAt: payment.verifiedAt, verifiedBy: payment.verifiedBy?.name || null,
    allowedTransitions: paymentTransitions[payment.status]
  })), page, pageSize, total });
}));

app.put('/api/admin/payments/:reference/status', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const { status } = z.object({ status: z.nativeEnum(PaymentStatus) }).parse(req.body);
  const booking = await prisma.booking.findUnique({ where: { reference: req.params.reference } });
  if (!booking) throw new HttpError(404, 'Booking was not found.');
  const now = new Date();
  const existing = await prisma.paymentRecord.findUnique({ where: { bookingId: booking.id } });
  const currentStatus = existing?.status || PaymentStatus.PENDING;
  if (currentStatus !== status && !paymentTransitions[currentStatus].includes(status)) {
    throw new HttpError(409, `Cannot change payment status from ${currentStatus} to ${status}.`);
  }
  const paymentResult = await prisma.$transaction(async (tx) => {
    const updated = await tx.paymentRecord.upsert({
      where: { bookingId: booking.id },
      create: {
        bookingId: booking.id, status,
        instructionsAt: status === PaymentStatus.INSTRUCTIONS_SENT ? now : null,
        reportedAt: status === PaymentStatus.REPORTED ? now : null,
        verifiedAt: status === PaymentStatus.VERIFIED ? now : null,
        refundedAt: status === PaymentStatus.REFUNDED ? now : null,
        verifiedById: status === PaymentStatus.VERIFIED ? admin.userId : null
      },
      update: {
        status,
        ...(status === PaymentStatus.INSTRUCTIONS_SENT ? { instructionsAt: now } : {}),
        ...(status === PaymentStatus.REPORTED ? { reportedAt: now } : {}),
        ...(status === PaymentStatus.VERIFIED ? { verifiedAt: now, verifiedById: admin.userId } : {}),
        ...(status === PaymentStatus.REFUNDED ? { refundedAt: now } : {})
      },
      include: { verifiedBy: { select: { name: true } } }
    });
    await audit(admin.userId, `PAYMENT_${status}`, 'Booking', booking.id, tx);
    let issuedTicket: { issuedAt: Date } | null = null;
    if (status === PaymentStatus.VERIFIED && booking.status === BookingStatus.CONFIRMED) {
      const currentTicket = await tx.ticket.findUnique({ where: { bookingId: booking.id }, select: { revokedAt: true } });
      if (!currentTicket || currentTicket.revokedAt) {
        issuedTicket = await tx.ticket.upsert({
          where: { bookingId: booking.id },
          create: { bookingId: booking.id, issuedAt: now },
          update: { revokedAt: null, issuedAt: now },
          select: { issuedAt: true }
        });
      }
    } else if (status === PaymentStatus.REFUND_PENDING || status === PaymentStatus.REFUNDED) {
      await tx.ticket.updateMany({ where: { bookingId: booking.id }, data: { revokedAt: now } });
    }
    if (booking.whatsappConsentAt && currentStatus !== status) {
      await enqueueWhatsAppNotification(tx, {
        bookingId: booking.id,
        recipientType: WhatsAppRecipientType.CUSTOMER,
        recipientUserId: booking.userId,
        event: WhatsAppNotificationEvent.PAYMENT_STATUS,
        eventValue: status,
        dedupeKey: `booking:${booking.id}:payment:${now.getTime()}`
      });
    }
    if (booking.whatsappConsentAt && issuedTicket) {
      await enqueueWhatsAppNotification(tx, {
        bookingId: booking.id,
        recipientType: WhatsAppRecipientType.CUSTOMER,
        recipientUserId: booking.userId,
        event: WhatsAppNotificationEvent.TICKET_ISSUED,
        eventValue: 'Ticket available',
        dedupeKey: `booking:${booking.id}:ticket:${issuedTicket.issuedAt.getTime()}`
      });
    }
    return { payment: updated, issuedTicket };
  });
  res.json({ payment: {
    bookingReference: booking.reference,
    status: paymentResult.payment.status,
    verifiedAt: paymentResult.payment.verifiedAt,
    verifiedBy: paymentResult.payment.verifiedBy?.name || null,
    allowedTransitions: paymentTransitions[paymentResult.payment.status]
  } });
}));

app.get('/api/admin/trips', adminOnly, asyncRoute(async (_req, res) => {
  const trips = await prisma.trip.findMany({ select: { id: true, name: true, bookingOpen: true, capacity: true, announcement: true, tripDate: true }, orderBy: { createdAt: 'asc' } });
  res.json({ trips });
}));

app.put('/api/admin/trips/:id', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const body = z.object({
    bookingOpen: z.boolean().optional(),
    announcement: z.string().trim().max(500).nullable().optional(),
    tripDate: z.string().datetime().nullable().optional()
  }).refine((value) => Object.keys(value).length > 0).parse(req.body);
  const trip = await prisma.$transaction(async (tx) => {
    const updated = await tx.trip.update({
      where: { id: req.params.id },
      data: {
        ...body,
        ...(body.tripDate !== undefined ? { tripDate: body.tripDate ? new Date(body.tripDate) : null } : {})
      }
    });
    await audit(admin.userId, 'TRIP_SETTINGS_UPDATED', 'Trip', updated.id, tx);
    return updated;
  });
  res.json({ trip: { id: trip.id, name: trip.name, bookingOpen: trip.bookingOpen, capacity: trip.capacity, announcement: trip.announcement, tripDate: trip.tripDate } });
}));

app.get('/api/admin/reports', adminOnly, asyncRoute(async (_req, res) => {
  const [bookingStatuses, paymentStatusesGrouped, seatTotal, passengerTotal] = await Promise.all([
    prisma.booking.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.paymentRecord.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.seatReservation.count(),
    prisma.bookingPassenger.count()
  ]);
  res.json({ reports: [
    { name: 'Booking status summary', description: bookingStatuses.map((item) => `${item.status}: ${item._count._all}`).join(', ') },
    { name: 'Manual payment status summary', description: paymentStatusesGrouped.map((item) => `${item.status}: ${item._count._all}`).join(', ') },
    { name: 'Seat allocations', description: String(seatTotal) },
    { name: 'Passenger records', description: String(passengerTotal) }
  ] });
}));

app.get('/api/admin/reports/export', adminOnly, asyncRoute(async (req, res) => {
  if (req.query.format !== 'csv') throw new HttpError(400, 'Only CSV export is supported.');
  if (req.query.scope === 'summary') {
    const [bookingStatuses, paymentStatusesGrouped, seatTotal, passengerTotal] = await Promise.all([
      prisma.booking.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.paymentRecord.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.seatReservation.count(),
      prisma.bookingPassenger.count()
    ]);
    const lines = [
      ['Report', 'Details'].map(csvCell).join(','),
      ['Booking status summary', bookingStatuses.map((item) => `${item.status}: ${item._count._all}`).join(', ')].map(csvCell).join(','),
      ['Manual payment status summary', paymentStatusesGrouped.map((item) => `${item.status}: ${item._count._all}`).join(', ')].map(csvCell).join(','),
      ['Seat allocations', String(seatTotal)].map(csvCell).join(','),
      ['Passenger records', String(passengerTotal)].map(csvCell).join(',')
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="mk-journeys-reports.csv"');
    res.send(lines.join('\r\n'));
    return;
  }
  if (req.query.scope !== undefined && req.query.scope !== 'passengers') {
    throw new HttpError(400, 'Unsupported report export scope.');
  }
  const { q } = z.object({ q: z.string().trim().max(100).optional() }).parse(req.query);
  const where = q ? {
    OR: [
      { name: { contains: q, mode: 'insensitive' as const } },
      { email: { contains: q, mode: 'insensitive' as const } },
      { phone: { contains: q } },
      { booking: { is: { reference: { contains: q, mode: 'insensitive' as const } } } }
    ]
  } : {};
  const total = await prisma.bookingPassenger.count({ where });
  if (total > 5000) throw new HttpError(413, 'Passenger CSV exports are limited to 5,000 matching records. Narrow the search and try again.');
  const passengers = await prisma.bookingPassenger.findMany({
    where,
    include: { seat: { select: { number: true } }, booking: { select: { reference: true, status: true, createdAt: true } } },
    orderBy: { booking: { createdAt: 'desc' } },
    take: 5000
  });
  const lines = [
    ['Booking reference','Booking status','Submitted at','Passenger name','Email','Phone','Seat'].map(csvCell).join(','),
    ...passengers.map((item) => [item.booking.reference,item.booking.status,item.booking.createdAt.toISOString(),item.name,item.email,item.phone,item.seat.number].map(csvCell).join(','))
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="mk-journeys-passengers.csv"');
  res.send(lines.join('\r\n'));
}));

app.get('/api/admin/activity-logs', adminOnly, asyncRoute(async (req, res) => {
  const { page, pageSize } = listPaginationSchema.parse(req.query);
  const [logs, total] = await Promise.all([
    prisma.adminActivityLog.findMany({
      include: { actor: { select: { name: true, email: true } } },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize
    }),
    prisma.adminActivityLog.count()
  ]);
  res.json({ logs: logs.map((log) => ({
    actor: log.actor.name, actorEmail: log.actor.email, action: log.action,
    recordType: log.recordType, recordId: log.recordId, createdAt: log.createdAt
  })), page, pageSize, total });
}));

app.get('/api/admin/whatsapp-notifications', adminOnly, asyncRoute(async (_req, res) => {
  const notifications = await prisma.whatsAppNotification.findMany({
    include: { booking: { select: { reference: true } } },
    orderBy: { createdAt: 'desc' },
    take: 500
  });
  res.json({ notifications: notifications.map((notification) => ({
    id: notification.id,
    bookingReference: notification.booking?.reference || null,
    recipientType: notification.recipientType,
    event: notification.event,
    eventValue: notification.eventValue,
    status: notification.status,
    attempts: notification.attempts,
    lastErrorCode: notification.lastErrorCode,
    createdAt: notification.createdAt,
    sentAt: notification.sentAt,
    deliveredAt: notification.deliveredAt,
    readAt: notification.readAt,
    failedAt: notification.failedAt
  })) });
}));

app.get('/api/admin/security', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const token = readCookie(req, config.cookieName);
  const currentTokenHash = token ? hashToken(token) : '';
  const [profile, sessions, loginHistory] = await Promise.all([
    prisma.user.findUnique({
      where: { id: admin.userId },
      select: { id: true, name: true, email: true, phone: true }
    }),
    prisma.session.findMany({
      where: { userId: admin.userId, expiresAt: { gt: new Date() } },
      select: { id: true, tokenHash: true, createdAt: true, expiresAt: true },
      orderBy: { createdAt: 'desc' }
    }),
    prisma.adminActivityLog.findMany({
      where: { actorId: admin.userId, action: 'ADMIN_LOGIN' },
      select: { createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 20
    })
  ]);
  if (!profile) throw new HttpError(404, 'Administrator profile was not found.');
  res.json({
    profile,
    sessions: sessions.map(({ tokenHash: _tokenHash, ...session }) => ({
      ...session,
      current: _tokenHash === currentTokenHash
    })),
    loginHistory,
    capabilities: {
      sessionTimeoutHours: config.sessionTtlHours,
      twoFactorAuthentication: false,
      failedLoginHistory: false
    }
  });
}));

app.post('/api/admin/security/password', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const body = z.object({
    currentPassword: z.string().min(1).max(128),
    newPassword: passwordSchema,
    confirmPassword: z.string().min(1).max(128)
  }).refine((value) => value.newPassword === value.confirmPassword, {
    path: ['confirmPassword'],
    message: 'Passwords do not match.'
  }).parse(req.body);
  if (body.currentPassword === body.newPassword) throw new HttpError(400, 'Choose a new password different from your current password.');
  const user = await prisma.user.findUnique({ where: { id: admin.userId }, select: { passwordHash: true } });
  if (!user || !(await argon2.verify(user.passwordHash, body.currentPassword))) {
    throw new HttpError(403, 'The current password is incorrect.');
  }
  const token = readCookie(req, config.cookieName);
  const currentSession = token
    ? await prisma.session.findUnique({ where: { tokenHash: hashToken(token) }, select: { id: true } })
    : null;
  const passwordHash = await argon2.hash(body.newPassword);
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: admin.userId }, data: { passwordHash } });
    await tx.session.deleteMany({
      where: { userId: admin.userId, ...(currentSession ? { id: { not: currentSession.id } } : {}) }
    });
    await audit(admin.userId, 'ADMIN_PASSWORD_CHANGED', 'User', admin.userId, tx);
  });
  res.json({ changed: true });
}));

app.delete('/api/admin/security/sessions/:id', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const sessionId = z.string().uuid().parse(req.params.id);
  const session = await prisma.session.findFirst({
    where: { id: sessionId, userId: admin.userId },
    select: { id: true, tokenHash: true }
  });
  if (!session) throw new HttpError(404, 'Session was not found.');
  const token = readCookie(req, config.cookieName);
  if (token && session.tokenHash === hashToken(token)) {
    throw new HttpError(400, 'Use Log out to end the current session.');
  }
  await prisma.$transaction(async (tx) => {
    await tx.session.delete({ where: { id: session.id } });
    await audit(admin.userId, 'ADMIN_SESSION_REVOKED', 'Session', session.id, tx);
  });
  res.status(204).end();
}));

app.get('/api/admin/settings', adminOnly, asyncRoute(async (_req, res) => {
  const settings = await getAdminSettings();
  res.json({
    settings,
    capabilities: {
      emailDeliveryConfigured: hasMailConfiguration,
      twoFactorAuthentication: false,
      failedLoginHistory: false,
      sessionTimeoutHours: config.sessionTtlHours
    }
  });
}));

app.put('/api/admin/settings', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const legacySchema = z.object({
    whatsappPhone: z.string().trim().max(20).optional(),
    bookingAnnouncement: z.string().trim().max(200).optional()
  }).strict().refine((value) => Object.keys(value).length > 0);
  const submitted = z.union([adminSettingsSchema, legacySchema]).parse(req.body);
  const previous = await getAdminSettings();
  let updates: Partial<AdminSettings>;
  if ('bookingAnnouncement' in submitted) {
    updates = {
      ...(submitted.whatsappPhone !== undefined ? { whatsappPhone: submitted.whatsappPhone } : {}),
      ...(submitted.bookingAnnouncement !== undefined ? { announcementMessage: submitted.bookingAnnouncement } : {})
    };
  } else {
    updates = submitted;
  }
  const settings = adminSettingsSchema.parse({ ...previous, ...updates });
  await prisma.$transaction(async (tx) => {
    await Promise.all([
      tx.appSetting.upsert({
        where: { key: 'adminSettings' },
        create: { key: 'adminSettings', value: JSON.stringify(settings) },
        update: { value: JSON.stringify(settings) }
      }),
      tx.appSetting.upsert({
        where: { key: 'whatsappPhone' },
        create: { key: 'whatsappPhone', value: settings.whatsappPhone },
        update: { value: settings.whatsappPhone }
      }),
      tx.appSetting.upsert({
        where: { key: 'bookingAnnouncement' },
        create: { key: 'bookingAnnouncement', value: settings.announcementMessage },
        update: { value: settings.announcementMessage }
      })
    ]);
    await audit(admin.userId, 'SETTINGS_UPDATED', 'AppSetting', 'business', tx);
  });
  res.json({ saved: true, settings });
}));

app.use((_req, _res, next) => next(new HttpError(404, 'Endpoint not found.')));
app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof z.ZodError) {
    res.status(400).json({ message: 'Please check the submitted information.', errors: error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })) });
    return;
  }
  if (error instanceof HttpError) {
    res.status(error.status).json({ message: error.message });
    return;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      res.status(409).json({ message: 'This record already exists or conflicts with another request.' });
      return;
    }
    if (error.code === 'P2025') {
      res.status(404).json({ message: 'The requested record was not found.' });
      return;
    }
  }
  const errorName = error instanceof Error ? error.name : 'UnknownError';
  const rawErrorCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
  const errorCode = rawErrorCode && /^[A-Z0-9_]{1,32}$/.test(rawErrorCode) ? rawErrorCode : undefined;
  const prismaMeta = error instanceof Prisma.PrismaClientKnownRequestError ? error.meta ?? {} : {};
  const modelName = typeof prismaMeta.modelName === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(prismaMeta.modelName)
    ? prismaMeta.modelName
    : undefined;
  const column = typeof prismaMeta.column === 'string' && /^[A-Za-z0-9_."-]{1,160}$/.test(prismaMeta.column)
    ? prismaMeta.column
    : undefined;
  const routePath = req.route?.path;
  const route = typeof routePath === 'string' && routePath.startsWith('/api/') ? routePath : undefined;
  console.error('Unhandled API error.', {
    name: errorName,
    ...(errorCode ? { code: errorCode } : {}),
    method: req.method,
    ...(route ? { route } : {}),
    ...(modelName ? { modelName } : {}),
    ...(column ? { column } : {})
  });
  res.status(500).json({ message: 'The service could not complete this request.' });
});

export { app };
