import compression from 'compression';
import cors from 'cors';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { generateTicketPdf } from './pdf.js';
import QRCode from 'qrcode';
import { z } from 'zod';
import { config, hasMailConfiguration, hasWhatsAppConfiguration } from './config.js';
import {
  sendNewBookingEmails,
  sendCustomerBookingConfirmedEmail,
  sendCustomerBookingCancelledEmail,
  sendCustomerBookingRejectedEmail
} from './mail.js';
import { bookingReference, csvCell, encryptAadhaar, hashToken, maskPassengerName, newOpaqueToken, safePublicUrl } from './utils.js';
import { formatTicketDateTime, getDefaultTicketLogoDataUrl, renderTicketHtml } from './ticket.js';
import {
  enqueueWhatsAppNotification,
  processWhatsAppWebhook,
  verifyWhatsAppWebhookChallenge,
  verifyWhatsAppWebhookSignature,
  getAdminWhatsAppNotificationsFirestore,
  WhatsAppNotificationEvent,
  WhatsAppRecipientType
} from './whatsapp.js';
import {
  createAdminActivityLogFirestore,
  getAdminActivityLogsFirestore,
  getPreviousTicketScanFirestore
} from './activityLogService.js';
import { auth, firestore } from './firebase.js';
import { verifyCustomerToken, optionalCustomerToken, verifyAdminToken } from './authMiddleware.js';
import {
  adminSettingsSchema,
  defaultAdminSettings,
  emailSchema,
  phoneSchema,
  passwordSchema,
  emptyOrEmailSchema,
  emptyOrPhoneSchema,
  CANONICAL_TRIP_ID,
  SEAT_LAYOUT
} from './settingsSchema.js';
import {
  lockSeatFirestore,
  releaseSeatLockFirestore,
  getActiveSeatLocksFirestore,
  getActiveSeatReservationsFirestore,
  createBookingFirestore,
  getCustomerBookingsFirestore,
  getBookingByReferenceFirestore,
  cancelBookingCustomerFirestore,
  getOrCreateCustomerProfile,
  updateCustomerProfile,
  getAdminDashboardMetricsFirestore,
  getAdminBookingsFirestore,
  updateAdminBookingStatusFirestore,
  updateAdminPaymentStatusFirestore,
  getAdminPaymentsFirestore,
  getAdminPassengersFirestore,
  verifyTicketTokenFirestore,
  getTripFirestore,
  getActiveTripFirestore,
  getSeatsFirestore,
  updateSeatEnabledFirestore,
  getAdminSettingsFirestore,
  updateAdminSettingsFirestore,
  getAdminSeatsFirestore,
  getAdminTripsFirestore,
  updateTripFirestore,
  getAdminReportsFirestore,
  BookingStatusEnum,
  PaymentStatusEnum
} from './firestoreService.js';

export const UserRole = Object.freeze({
  CUSTOMER: 'CUSTOMER',
  ADMIN: 'ADMIN'
});
export const BookingStatus = BookingStatusEnum;
export const PaymentStatus = PaymentStatusEnum;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const asyncRoute = (handler) =>
  (req, res, next) => { void handler(req, res).catch(next); };

const requiredUser = (req) => {
  if (req.admin) {
    return { userId: req.admin.uid, uid: req.admin.uid, role: UserRole.ADMIN, name: req.admin.name, email: req.admin.email };
  }
  if (!req.auth) throw new HttpError(401, 'Sign in is required.');
  return req.auth;
};
const requiredCustomer = (req) => {
  const user = requiredUser(req);
  if (user.role !== UserRole.CUSTOMER) throw new HttpError(403, 'Customer access is required.');
  return user;
};

const adminOnly = (req, res, next) => {
  return verifyAdminToken(req, res, (err) => {
    if (err) return next(err);
    if (req.admin) {
      req.auth = { userId: req.admin.uid, role: UserRole.ADMIN, name: req.admin.name, email: req.admin.email };
    }
    next();
  });
};

const listPaginationSchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50)
});
const paymentTransitions = {
  PENDING: [PaymentStatus.INSTRUCTIONS_SENT, PaymentStatus.REPORTED],
  INSTRUCTIONS_SENT: [PaymentStatus.REPORTED, PaymentStatus.VERIFIED],
  REPORTED: [PaymentStatus.INSTRUCTIONS_SENT, PaymentStatus.VERIFIED],
  VERIFIED: [PaymentStatus.REFUND_PENDING, PaymentStatus.REFUNDED],
  REFUND_PENDING: [PaymentStatus.VERIFIED, PaymentStatus.REFUNDED],
  REFUNDED: []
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
const encryptedAadhaar = (value) => {
  if (!value) return {};
  if (!config.aadhaarEncryptionKey) throw new HttpError(503, 'Aadhaar storage is unavailable until encryption is configured.');
  return { aadhaarEncrypted: encryptAadhaar(value, Buffer.from(config.aadhaarEncryptionKey, 'base64')) };
};

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', config.nodeEnv === 'production' ? 1 : false);
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
}));
app.use(compression());
app.use(cors({
  origin(origin, callback) {
    if (!origin || config.webOrigins.includes(origin)) return callback(null, true);
    return callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json({
  limit: '32kb',
  type: 'application/json',
  verify(req, _res, buffer) {
    req.rawBody = Buffer.from(buffer);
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

const bookingLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false
});
const publicVerifyLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many verification requests. Please wait a minute and try again.' }
});
const ticketRenderLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many ticket requests. Please wait a minute and try again.' }
});
const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-7',
  legacyHeaders: false
});

async function getActiveTrip() {
  const fsTrip = await getActiveTripFirestore();
  if (fsTrip) return fsTrip;
  throw new HttpError(503, 'Booking is currently unavailable.');
}

async function getFirstTrip() {
  try {
    const fsTrip = await getTripFirestore(CANONICAL_TRIP_ID);
    if (fsTrip) return fsTrip;
  } catch (err) {
    if (err?.status !== 404) throw err;
  }
  return {
    id: CANONICAL_TRIP_ID,
    name: 'MK JOURNEYS Strangers Trip',
    capacity: 21,
    bookingOpen: true,
    announcement: '',
    tripDate: null
  };
}

async function getAdminSettings() {
  const fsSettings = await getAdminSettingsFirestore();
  if (fsSettings) return fsSettings;
  return {
    ...defaultAdminSettings,
    whatsappPhone: config.adminPhone,
    announcementMessage: ''
  };
}

async function audit(actorId, action, recordType, recordId, metadata = {}, maybeActorEmail = null, maybeActorName = null) {
  const safeMetadata = typeof metadata === 'object' && metadata !== null ? metadata : {};
  const actorEmail = typeof maybeActorEmail === 'string' ? maybeActorEmail : null;
  const actorName = typeof maybeActorName === 'string' ? maybeActorName : null;

  try {
    await createAdminActivityLogFirestore({
      actorId,
      actorEmail,
      actorName,
      action,
      recordType,
      recordId,
      metadata: safeMetadata
    });
  } catch (err) {
    console.error('Audit log failure in Firestore:', err?.message || err);
  }
}

const healthCheck = asyncRoute(async (_req, res) => {
  if (firestore) {
    await firestore.collection('settings').doc('admin').get();
  }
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
  if (!verifyWhatsAppWebhookSignature(req.rawBody, req.get('x-hub-signature-256'))) {
    throw new HttpError(401, 'Webhook signature is invalid.');
  }
  await processWhatsAppWebhook(req.body);
  res.status(200).json({ received: true });
}));

app.all('/api/auth/*', (_req, res) => {
  res.status(410).json({
    message: 'Legacy authentication has been decommissioned. Please sign in using Firebase Authentication.'
  });
});

app.post('/api/admin/auth/login', (_req, res) => {
  res.status(410).json({
    message: 'PostgreSQL administrator authentication has been decommissioned. Please sign in using Firebase Authentication.'
  });
});

app.get('/api/admin/auth/me', adminOnly, asyncRoute(async (req, res) => {
  res.json({
    admin: {
      id: req.admin.uid,
      uid: req.admin.uid,
      name: req.admin.name,
      email: req.admin.email,
      role: 'ADMIN',
      emailVerified: true
    }
  });
}));

app.get('/api/seats', asyncRoute(async (_req, res) => {
  const [trip, settings] = await Promise.all([getFirstTrip(), getAdminSettings()]);
  const seats = await getSeatsFirestore(trip.id);
  res.json({
    bookingOpen: trip.bookingOpen && settings.bookingsEnabled && !settings.maintenanceMode,
    announcement: settings.announcementMessage || trip.announcement || '',
    cancellationPolicy: settings.cancellationPolicy,
    contactEmail: settings.contactEmail,
    contactPhone: settings.contactPhone,
    maxPassengersPerBooking: settings.maxPassengersPerBooking,
    maxConcurrentLocksPerUser: settings.maxConcurrentLocksPerUser,
    seatLockMinutes: settings.seatLockMinutes,
    seats
  });
}));

app.post('/api/seats/lock', bookingLimiter, verifyCustomerToken, asyncRoute(async (req, res) => {
  const { seatNumber } = z.object({ seatNumber: z.number().int().min(1).max(21) }).parse(req.body);
  const [settings, trip] = await Promise.all([getAdminSettings(), getActiveTrip()]);
  if (settings.maintenanceMode || !settings.bookingsEnabled || !trip.bookingOpen) {
    throw new HttpError(503, 'Booking is currently unavailable.');
  }

  let result;
  try {
    result = await lockSeatFirestore({
      tripId: trip.id,
      seatNumber,
      userId: req.customer.uid,
      ttlMinutes: settings.seatLockMinutes,
      maxConcurrentLocks: settings.maxConcurrentLocksPerUser ?? 6
    });
  } catch (err) {
    if (err.status) throw new HttpError(err.status, err.message);
    throw err;
  }
  res.json(result);
}));

app.delete('/api/seats/lock', verifyCustomerToken, asyncRoute(async (req, res) => {
  const { seatNumber } = z.object({ seatNumber: z.number().int().min(1).max(21) }).parse(req.body);
  const trip = await getFirstTrip();
  try {
    await releaseSeatLockFirestore({
      tripId: trip.id,
      seatNumber,
      userId: req.customer.uid
    });
  } catch (err) {
    if (err.status) throw new HttpError(err.status, err.message);
    throw err;
  }
  res.status(204).end();
}));

function buildWhatsAppLink(phone, message) {
  const digits = phone.replace(/\D/g, '');
  if (!digits) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

async function getAdminPhone() {
  const settings = await getAdminSettings();
  return settings.whatsappPhone || config.adminPhone;
}

app.post('/api/bookings', bookingLimiter, verifyCustomerToken, asyncRoute(async (req, res) => {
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

  const settings = await getAdminSettings();
  if (settings.maintenanceMode || !settings.bookingsEnabled) throw new HttpError(503, 'Booking is currently unavailable.');
  if (body.seats.length > settings.maxPassengersPerBooking) {
    throw new HttpError(400, `A booking can include at most ${settings.maxPassengersPerBooking} passenger${settings.maxPassengersPerBooking === 1 ? '' : 's'}.`);
  }

  const trip = await getActiveTrip();
  if (!trip.bookingOpen) throw new HttpError(503, 'Booking is currently unavailable.');
  if (body.seats.length > trip.capacity) throw new HttpError(400, 'The passenger count exceeds this trip capacity.');
  if (new Set(body.passengers.map((passenger) => passenger.email)).size !== body.passengers.length) {
    throw new HttpError(400, 'Each passenger must have a unique email address.');
  }

  const customerProfile = await getOrCreateCustomerProfile(req.customer.uid, req.customer);

  const preparedPassengers = body.passengers.map((p) => ({
    ...p,
    ...(p.aadhaarNumber && config.aadhaarEncryptionKey ? encryptedAadhaar(p.aadhaarNumber) : {})
  }));

  let result;
  try {
    result = await createBookingFirestore({
      customerUid: req.customer.uid,
      customerEmail: req.customer.email || customerProfile.email,
      customerName: customerProfile.name || req.customer.name || 'Customer',
      customerPhone: customerProfile.phone || '',
      tripId: trip.id,
      seats: body.seats,
      passengers: preparedPassengers,
      idempotencyKey: body.idempotencyKey,
      whatsappConsent: body.whatsappConsent,
      maxPassengers: settings.maxPassengersPerBooking,
      pendingBookingExpiryMinutes: settings.pendingBookingExpiryMinutes
    });
  } catch (err) {
    if (err.status) throw new HttpError(err.status, err.message);
    throw err;
  }

  if (result.isDuplicate) {
    res.status(200).json({ booking: result.booking });
    return;
  }

  if (body.whatsappConsent) {
    await enqueueWhatsAppNotification({
      bookingReference: result.booking.reference,
      recipientType: 'CUSTOMER',
      recipientUserId: req.customer.uid,
      phone: customerProfile.phone || '',
      event: 'BOOKING_REQUESTED',
      eventValue: 'PENDING',
      dedupeKey: `booking:${result.booking.reference}:created`
    }).catch(() => {});
  }

  // Safe awaited email dispatch for customer acknowledgement and admin notification
  try {
    await sendNewBookingEmails({
      reference: result.booking.reference,
      status: result.booking.status,
      seats: body.seats,
      passengers: body.passengers.map((p) => ({
        seatNumber: p.seatNumber,
        name: p.fullName || p.name || 'Passenger',
        fullName: p.fullName || p.name || 'Passenger',
        phone: p.phone || '',
        email: p.email || ''
      })),
      customerName: customerProfile.name || req.customer.name || 'Customer',
      customerEmail: req.customer.email || customerProfile.email || '',
      customerPhone: customerProfile.phone || '',
      createdAt: new Date()
    });
  } catch (err) {
    console.error('Unhandled failure in new booking email notifications.', {
      reference: result.booking.reference,
      code: err?.code || 'DISPATCH_ERROR'
    });
  }

  const message = [
    'MK JOURNEYS booking request',
    `Reference: ${result.booking.reference}`,
    `Customer: ${customerProfile.name || req.customer.name || 'Customer'}`,
    `Phone: ${customerProfile.phone || ''}`,
    `Seats: ${body.seats.sort((a,b) => a-b).join(', ')}`,
    `Passenger count: ${body.passengers.length}`,
    'Status: PENDING'
  ].join('\n');
  const whatsappUrl = buildWhatsAppLink(await getAdminPhone(), message);
  res.status(201).json({ booking: result.booking, status: 'PENDING', whatsappUrl });
}));

app.get('/api/bookings/my-bookings', verifyCustomerToken, asyncRoute(async (req, res) => {
  const bookings = await getCustomerBookingsFirestore(req.customer.uid);
  res.json({ bookings });
}));

app.get('/api/bookings/:reference', asyncRoute(async (req, res) => {
  let customerUid = null;
  let isAdmin = false;
  const authHeader = req.headers.authorization;
  if (authHeader) {
    try {
      const [scheme, token] = authHeader.trim().split(/\s+/);
      if (scheme?.toLowerCase() === 'bearer' && token && auth) {
        const decoded = await auth.verifyIdToken(token);
        if (decoded?.uid) customerUid = decoded.uid;
        if (decoded?.admin === true || decoded?.role === 'ADMIN') isAdmin = true;
      }
    } catch {}
  }
  if (req.auth?.role === UserRole.ADMIN || req.admin?.role === 'ADMIN') isAdmin = true;
  if (!customerUid && !req.auth && !req.admin && !isAdmin) throw new HttpError(401, 'Sign in is required.');

  try {
    const booking = await getBookingByReferenceFirestore(req.params.reference, customerUid, isAdmin);
    res.json({ booking });
    return;
  } catch (err) {
    if (err.status) throw new HttpError(err.status, err.message);
    throw err;
  }
}));

app.post('/api/bookings/:reference/cancel', verifyCustomerToken, asyncRoute(async (req, res) => {
  const settings = await getAdminSettings();
  const updated = await cancelBookingCustomerFirestore(req.params.reference, req.customer.uid, settings.allowCancellationRequests);
  res.json({ booking: updated });
}));

app.get('/api/profile', asyncRoute(async (req, res) => {
  const authHeader = req.headers.authorization;
  if (authHeader) {
    try {
      const [scheme, token] = authHeader.trim().split(/\s+/);
      if (scheme?.toLowerCase() === 'bearer' && token && auth) {
        const decoded = await auth.verifyIdToken(token, true);
        if (decoded?.uid) {
          if (decoded.admin === true && decoded.role === 'ADMIN') {
            let adminName = decoded.name || 'Administrator';
            let adminPhone = '';
            if (firestore) {
              const docSnap = await firestore.collection('admins').doc(decoded.uid).get();
              if (!docSnap.exists || docSnap.data()?.active !== true) {
                console.warn('Admin profile GET rejected.', { reason: docSnap.exists ? 'inactive-admin' : 'missing-admin-profile' });
                throw new HttpError(403, 'Administrator access is not permitted.');
              }
              const d = docSnap.data();
              adminName = d.name || adminName;
              adminPhone = d.phone || '';
            }
            res.json({ profile: { id: decoded.uid, name: adminName, email: decoded.email || '', phone: adminPhone } });
            return;
          }
          const profile = await getOrCreateCustomerProfile(decoded.uid, {
            email: decoded.email,
            name: decoded.name
          });
          res.json({ profile });
          return;
        }
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
    }
  }

  throw new HttpError(401, 'Sign in is required.');
}));

app.put('/api/profile', asyncRoute(async (req, res) => {
  const body = profileSchema.pick({ name: true, phone: true }).parse(req.body);

  const authHeader = req.headers.authorization;
  if (authHeader) {
    try {
      const [scheme, token] = authHeader.trim().split(/\s+/);
      if (scheme?.toLowerCase() === 'bearer' && token && auth) {
        const decoded = await auth.verifyIdToken(token, true);
        if (decoded?.uid) {
          if (decoded.admin === true && decoded.role === 'ADMIN') {
            if (firestore) {
              const docRef = firestore.collection('admins').doc(decoded.uid);
              const docSnap = await docRef.get();
              if (!docSnap.exists || docSnap.data()?.active !== true) {
                console.warn('Admin profile PUT rejected.', { reason: docSnap.exists ? 'inactive-admin' : 'missing-admin-profile' });
                throw new HttpError(403, 'Administrator access is not permitted.');
              }
              await docRef.set({
                name: body.name,
                phone: body.phone,
                updatedAt: new Date()
              }, { merge: true });
            }
            res.json({ profile: { id: decoded.uid, name: body.name, phone: body.phone, email: decoded.email || '' } });
            return;
          }
          const profile = await updateCustomerProfile(decoded.uid, body);
          res.json({ profile });
          return;
        }
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
    }
  }

  throw new HttpError(401, 'Sign in is required.');
}));

app.get('/api/tickets/verify/:token', publicVerifyLimiter, asyncRoute(async (req, res) => {
  const token = z.string().min(1).max(200).parse(req.params.token);
  try {
    const fsTicket = await verifyTicketTokenFirestore(token);
    if (fsTicket && fsTicket.booking && !fsTicket.expired) {
      const b = fsTicket.booking;
      if (b.status === BookingStatusEnum.CONFIRMED &&
          b.payment?.status === PaymentStatusEnum.VERIFIED &&
          b.ticket?.id &&
          !b.ticket?.revokedAt) {
        const passengers = (b.passengers || []).map((passenger) => ({
          name: maskPassengerName(passenger.fullName || passenger.name),
          seatNumber: passenger.seatNumber
        })).sort((left, right) => left.seatNumber - right.seatNumber);

        res.setHeader('Cache-Control', 'no-store');
        res.json({
          valid: true,
          reference: b.reference,
          status: 'CONFIRMED',
          paymentStatus: 'Payment Verified',
          bookedAt: formatTicketDateTime(b.createdAt?.toDate ? b.createdAt.toDate() : new Date(b.createdAt)),
          passengers,
          seats: (b.seats || []).sort((a,b) => a-b)
        });
        return;
      }
    }
  } catch {}

  throw new HttpError(404, 'Ticket is invalid, revoked, cancelled, or no longer valid.');
}));

const adminTicketScanInput = z.object({
  token: z.string().trim().min(1).max(200).optional(),
  reference: z.string().trim().min(1).max(20).optional()
}).strict().refine((value) => Boolean(value.token) !== Boolean(value.reference));
const cancelledTicketBookingStatuses = [
  BookingStatus.CANCELLED,
  BookingStatus.REJECTED,
  BookingStatus.REFUND_PENDING,
  BookingStatus.REFUNDED
];
const pendingTicketBookingStatuses = [
  BookingStatus.PENDING,
  BookingStatus.UNDER_REVIEW,
  BookingStatus.CANCELLATION_REQUESTED
];

app.post('/api/admin/tickets/verify', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const parsedInput = adminTicketScanInput.safeParse(req.body);
  if (!parsedInput.success) {
    await audit(admin.userId, 'TICKET_SCAN_INVALID_QR_CODE', 'TicketScan', 'UNKNOWN');
    res.json({ result: 'INVALID_QR_CODE', scanTimestamp: new Date().toISOString(), booking: null, previousScan: null });
    return;
  }

  const input = parsedInput.data;
  const scannedToken = input.token;
  const isTokenLookup = typeof scannedToken === 'string';
  const reference = input.reference?.toUpperCase();
  const validReference = reference ? /^MK-[A-Z0-9]{6,20}$/.test(reference) : false;
  const now = new Date();

  // Authoritative Firestore verification
  let fsBooking = null;
  let isTokenExpired = false;
  if (isTokenLookup) {
    try {
      const fsTicket = await verifyTicketTokenFirestore(scannedToken);
      if (fsTicket) {
        fsBooking = fsTicket.booking;
        if (fsTicket.expired) isTokenExpired = true;
      }
    } catch {}
  } else if (reference && validReference) {
    try {
      fsBooking = await getBookingByReferenceFirestore(reference, '', true);
    } catch {}
  }

  if (fsBooking) {
    let fsResult = 'VALID';
    const status = fsBooking.status;
    const ticket = fsBooking.ticket;
    const payment = fsBooking.payment;

    if (isTokenExpired) {
      fsResult = 'EXPIRED_TOKEN';
    } else if (cancelledTicketBookingStatuses.includes(status)) {
      fsResult = 'CANCELLED';
    } else if (ticket?.revokedAt) {
      fsResult = 'REVOKED';
    } else if (pendingTicketBookingStatuses.includes(status) || !ticket?.id) {
      fsResult = 'BOOKING_PENDING';
    } else if (!payment || payment.status !== 'VERIFIED') {
      fsResult = 'PAYMENT_PENDING';
    } else {
      fsResult = 'VALID';
    }

    let previousScan = await getPreviousTicketScanFirestore(fsBooking.reference);
    await audit(admin.userId, `TICKET_SCAN_${fsResult}`, 'TicketScan', fsBooking.reference, {}, req.admin?.email, req.admin?.name || req.auth?.name);

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      result: fsResult,
      scanTimestamp: now.toISOString(),
      previousScan: previousScan ? {
        result: previousScan.result || previousScan.action?.replace(/^TICKET_SCAN_/, '') || 'VALID',
        scannedAt: previousScan.scannedAt || previousScan.createdAt,
        administrator: previousScan.administratorName || previousScan.administrator || previousScan.actor?.name || 'Administrator'
      } : null,
      booking: {
        reference: fsBooking.reference,
        ticketId: ticket?.id ?? null,
        bookingStatus: fsBooking.status,
        bookingDate: fsBooking.createdAt,
        passengers: (fsBooking.passengers || [])
          .map((p) => ({
            fullName: p.fullName || p.name,
            email: p.email,
            phone: p.phone,
            address: p.address,
            emergencyContactName: p.emergencyName,
            emergencyContactNumber: p.emergencyPhone,
            seatNumber: p.seatNumber
          }))
          .sort((left, right) => left.seatNumber - right.seatNumber),
        payment: {
          status: payment?.status ?? 'PENDING',
          verifiedAt: payment?.verifiedAt ?? null
        },
        ticket: ticket ? {
          issuedAt: ticket.issuedAt,
          revokedAt: ticket.revokedAt,
          valid: fsResult === 'VALID'
        } : null
      }
    });
    return;
  }

  await audit(admin.userId, 'TICKET_SCAN_INVALID_QR_CODE', 'TicketScan', scannedToken || reference || 'UNKNOWN', {}, req.admin?.email, req.admin?.name || req.auth?.name);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    result: 'INVALID_QR_CODE',
    scanTimestamp: now.toISOString(),
    booking: null,
    previousScan: null
  });
}));

async function loadIssuedTicket(req, reference) {
  let customerUid = null;
  let isAdmin = false;
  const authHeader = req.headers.authorization;
  if (authHeader) {
    try {
      const [scheme, token] = authHeader.trim().split(/\s+/);
      if (scheme?.toLowerCase() === 'bearer' && token && auth) {
        const decoded = await auth.verifyIdToken(token);
        if (decoded?.uid) customerUid = decoded.uid;
        if (decoded?.admin === true || decoded?.role === 'ADMIN') isAdmin = true;
      }
    } catch {}
  }
  if (req.auth?.role === UserRole.ADMIN || req.admin?.role === 'ADMIN') isAdmin = true;
  if (!customerUid && !req.auth && !req.admin && !isAdmin) throw new HttpError(401, 'Sign in is required.');

  let fsBooking;
  try {
    fsBooking = await getBookingByReferenceFirestore(reference, customerUid, isAdmin);
  } catch (err) {
    if (err.status === 404) throw new HttpError(404, 'Ticket was not found.');
    throw err;
  }
  if (!fsBooking) throw new HttpError(404, 'Ticket was not found.');
  if (fsBooking.status !== BookingStatusEnum.CONFIRMED) {
    throw new HttpError(409, 'A ticket is available only after booking confirmation and payment verification.');
  }
  if (fsBooking.payment?.status !== PaymentStatusEnum.VERIFIED) {
    throw new HttpError(409, 'A ticket is available only after booking confirmation and payment verification.');
  }
  if (!fsBooking.ticket?.id || fsBooking.ticket?.revokedAt) {
    throw new HttpError(409, 'A ticket is available only after booking confirmation and payment verification.');
  }
  return {
    reference: fsBooking.reference,
    createdAt: fsBooking.createdAt,
    passengers: (fsBooking.passengers || []).map((p) => ({
      name: p.fullName || p.name,
      seat: { number: p.seatNumber }
    })),
    ticket: fsBooking.ticket,
    payment: fsBooking.payment
  };
}

async function createTicketHtml(booking) {
  const settings = await getAdminSettings();
  const rawToken = booking.ticket?.id || newOpaqueToken();
  if (booking.ticket?.id && rawToken) {
    try {
      if (firestore) {
        const tokenHash = hashToken(rawToken);
        await firestore.collection('ticketTokens').doc(tokenHash).set({
          ticketId: booking.ticket.id,
          bookingReference: booking.reference,
          createdAt: new Date()
        }, { merge: true });
      }
    } catch {}
  }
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
    passengers: (booking.passengers || [])
      .map((passenger) => ({
        name: passenger.name || passenger.fullName,
        seatNumber: passenger.seatNumber || (passenger.seat ? passenger.seat.number : 0)
      }))
      .sort((left, right) => left.seatNumber - right.seatNumber),
    bookedAt: booking.createdAt,
    paymentStatus: (booking.payment?.status === PaymentStatus.VERIFIED || booking.payment?.status === 'VERIFIED') ? 'PAYMENT VERIFIED' : 'PAYMENT PENDING',
    ticketFooter: settings.ticketFooter,
    supportContact: [settings.contactPhone, settings.contactEmail].filter(Boolean).join(' · '),
    qrDataUrl,
    verificationUrl,
    downloadUrl: `/api/tickets/${encodeURIComponent(booking.reference)}/download`
  });
}

app.get('/api/tickets/:reference/preview', ticketRenderLimiter, asyncRoute(async (req, res) => {
  const booking = await loadIssuedTicket(req, req.params.reference);
  const html = await createTicketHtml(booking);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
  );
  res.type('html').send(html);
}));

app.get('/api/tickets/:reference/download', ticketRenderLimiter, asyncRoute(async (req, res) => {
  const booking = await loadIssuedTicket(req, req.params.reference);
  const html = await createTicketHtml(booking);
  const pdf = await generateTicketPdf(html);
  const filenameReference = booking.reference.replace(/[^A-Z0-9-]/gi, '');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="mk-ticket-${filenameReference}.pdf"`);
  res.send(Buffer.from(pdf));
}));

app.get('/api/admin/dashboard', adminOnly, asyncRoute(async (_req, res) => {
  const [trip, metrics] = await Promise.all([
    getFirstTrip(),
    getAdminDashboardMetricsFirestore(CANONICAL_TRIP_ID)
  ]);
  res.json({ dashboard: metrics });
}));

app.get('/api/admin/bookings', adminOnly, asyncRoute(async (req, res) => {
  const { page, pageSize } = listPaginationSchema.parse(req.query);
  const [trip, adminPhone] = await Promise.all([
    getFirstTrip(),
    getAdminPhone()
  ]);

  const fsResult = await getAdminBookingsFirestore({
    tripId: trip.id,
    page,
    pageSize,
    buildWhatsAppLinkFn: buildWhatsAppLink,
    adminPhone
  });
  res.json(fsResult);
}));

app.put('/api/admin/bookings/:id/status', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const { status } = z.object({ status: z.nativeEnum(BookingStatus) }).parse(req.body);

  const fsResult = await updateAdminBookingStatusFirestore({
    reference: req.params.id,
    status,
    adminId: admin.userId
  });
  await audit(admin.userId, `BOOKING_${status}`, 'Booking', req.params.id, {
    previousStatus: fsResult.prevBooking?.status,
    newStatus: status
  }, req.admin?.email);

  if (fsResult.prevBooking?.whatsappConsentAt && fsResult.prevBooking?.status !== status) {
    await enqueueWhatsAppNotification({
      bookingReference: req.params.id,
      recipientType: 'CUSTOMER',
      phone: fsResult.prevBooking.customerPhone,
      event: 'BOOKING_STATUS',
      eventValue: status,
      dedupeKey: `booking:${req.params.id}:status:${status}`
    }).catch(() => {});
  }
  if (fsResult.prevBooking?.whatsappConsentAt && fsResult.issuedTicket) {
    await enqueueWhatsAppNotification({
      bookingReference: req.params.id,
      recipientType: 'CUSTOMER',
      phone: fsResult.prevBooking.customerPhone,
      event: 'TICKET_ISSUED',
      eventValue: 'Ticket available',
      dedupeKey: `booking:${req.params.id}:ticket:${Date.now()}`
    }).catch(() => {});
  }

  // Status transition customer email notifications (awaited for serverless reliability)
  const prevBookingStatus = fsResult.prevBooking?.status;
  const currentPaymentStatus = fsResult.prevBooking?.payment?.status;
  const isStatusTransition = prevBookingStatus !== status;

  if (isStatusTransition) {
    if (status === BookingStatusEnum.CONFIRMED && currentPaymentStatus === PaymentStatusEnum.VERIFIED && fsResult.ticketAvailable) {
      try {
        await sendCustomerBookingConfirmedEmail({
          reference: req.params.id,
          customerName: fsResult.prevBooking?.customerName || 'Customer',
          customerEmail: fsResult.prevBooking?.customerEmail || '',
          customerPhone: fsResult.prevBooking?.customerPhone || '',
          seats: fsResult.prevBooking?.seats || [],
          passengers: fsResult.prevBooking?.passengers || [],
          payment: fsResult.prevBooking?.payment || {},
          ticket: fsResult.issuedTicket || fsResult.prevBooking?.ticket || {}
        });
      } catch (err) {
        console.error('Unhandled failure during booking confirmation email dispatch.', {
          reference: req.params.id,
          code: err?.code || 'DISPATCH_ERROR'
        });
      }
    } else if (status === BookingStatusEnum.CANCELLED) {
      try {
        await sendCustomerBookingCancelledEmail({
          reference: req.params.id,
          customerName: fsResult.prevBooking?.customerName || 'Customer',
          customerEmail: fsResult.prevBooking?.customerEmail || '',
          customerPhone: fsResult.prevBooking?.customerPhone || '',
          seats: fsResult.prevBooking?.seats || [],
          passengers: fsResult.prevBooking?.passengers || [],
          payment: fsResult.prevBooking?.payment || {}
        });
      } catch (err) {
        console.error('Unhandled failure during booking cancellation email dispatch.', {
          reference: req.params.id,
          code: err?.code || 'DISPATCH_ERROR'
        });
      }
    } else if (status === BookingStatusEnum.REJECTED) {
      try {
        await sendCustomerBookingRejectedEmail({
          reference: req.params.id,
          customerName: fsResult.prevBooking?.customerName || 'Customer',
          customerEmail: fsResult.prevBooking?.customerEmail || '',
          customerPhone: fsResult.prevBooking?.customerPhone || '',
          seats: fsResult.prevBooking?.seats || [],
          passengers: fsResult.prevBooking?.passengers || []
        });
      } catch (err) {
        console.error('Unhandled failure during booking rejection email dispatch.', {
          reference: req.params.id,
          code: err?.code || 'DISPATCH_ERROR'
        });
      }
    }
  }

  res.json({
    booking: fsResult.booking,
    ticketAvailable: fsResult.ticketAvailable
  });
}));

app.get('/api/admin/passengers', adminOnly, asyncRoute(async (req, res) => {
  const { page, pageSize } = listPaginationSchema.parse(req.query);
  const { q } = z.object({ q: z.string().trim().max(100).optional() }).parse(req.query);
  const fsResult = await getAdminPassengersFirestore({ page, pageSize, q: q || '' });
  res.json(fsResult);
}));

app.get('/api/admin/seats', adminOnly, asyncRoute(async (_req, res) => {
  const trip = await getFirstTrip();
  const seats = await getAdminSeatsFirestore(trip.id);
  res.json({ seats });
}));

app.put('/api/admin/seats/:number', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const number = z.coerce.number().int().min(1).max(21).parse(req.params.number);
  const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
  const trip = await getFirstTrip();

  let updatedSeat;
  try {
    updatedSeat = await updateSeatEnabledFirestore(trip.id, number, enabled);
  } catch (err) {
    if (err.status) throw new HttpError(err.status, err.message);
    throw err;
  }

  await audit(admin.userId, enabled ? 'SEAT_ENABLED' : 'SEAT_DISABLED', 'Seat', `seat-${number}`);
  res.json({ seat: updatedSeat });
}));

app.get('/api/admin/payments', adminOnly, asyncRoute(async (req, res) => {
  const { page, pageSize } = listPaginationSchema.parse(req.query);
  const fsResult = await getAdminPaymentsFirestore({ page, pageSize });
  res.json(fsResult);
}));

app.put('/api/admin/payments/:reference/status', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const { status } = z.object({ status: z.nativeEnum(PaymentStatus) }).parse(req.body);
  const adminName = req.admin?.name || 'Administrator';

  const fsResult = await updateAdminPaymentStatusFirestore({
    reference: req.params.reference,
    status,
    adminId: admin.userId,
    adminName
  });
  await audit(admin.userId, `PAYMENT_${status}`, 'Booking', req.params.reference, {
    paymentStatus: status
  }, req.admin?.email);

  if (fsResult.payment?.prevBooking?.whatsappConsentAt) {
    await enqueueWhatsAppNotification({
      bookingReference: req.params.reference,
      recipientType: 'CUSTOMER',
      phone: fsResult.payment.prevBooking.customerPhone,
      event: 'PAYMENT_STATUS',
      eventValue: status,
      dedupeKey: `booking:${req.params.reference}:payment:${status}`
    }).catch(() => {});
  }
  if (fsResult.payment?.prevBooking?.whatsappConsentAt && fsResult.issuedTicket) {
    await enqueueWhatsAppNotification({
      bookingReference: req.params.reference,
      recipientType: 'CUSTOMER',
      phone: fsResult.payment.prevBooking.customerPhone,
      event: 'TICKET_ISSUED',
      eventValue: 'Ticket available',
      dedupeKey: `booking:${req.params.reference}:ticket:${Date.now()}`
    }).catch(() => {});
  }

  // Payment status transition customer email notifications (awaited for serverless reliability)
  const prevBooking = fsResult.payment?.prevBooking || {};
  const currentBookingStatus = prevBooking.status;
  const prevPaymentStatus = prevBooking.payment?.status;
  const isPaymentTransition = prevPaymentStatus !== status;

  if (isPaymentTransition) {
    if (status === PaymentStatusEnum.VERIFIED && currentBookingStatus === BookingStatusEnum.CONFIRMED && (fsResult.issuedTicket || prevBooking.ticket?.id)) {
      try {
        await sendCustomerBookingConfirmedEmail({
          reference: req.params.reference,
          customerName: prevBooking.customerName || 'Customer',
          customerEmail: prevBooking.customerEmail || '',
          customerPhone: prevBooking.customerPhone || '',
          seats: prevBooking.seats || [],
          passengers: prevBooking.passengers || [],
          payment: { ...(prevBooking.payment || {}), status: PaymentStatusEnum.VERIFIED },
          ticket: fsResult.issuedTicket || prevBooking.ticket || {}
        });
      } catch (err) {
        console.error('Unhandled failure during booking confirmation email dispatch.', {
          reference: req.params.reference,
          code: err?.code || 'DISPATCH_ERROR'
        });
      }
    }
  }

  res.json({ payment: fsResult.payment });
}));

app.get('/api/admin/trips', adminOnly, asyncRoute(async (_req, res) => {
  const trips = await getAdminTripsFirestore();
  res.json({ trips });
}));

app.put('/api/admin/trips/:id', adminOnly, asyncRoute(async (req, res) => {
  const admin = requiredUser(req);
  const body = z.object({
    bookingOpen: z.boolean().optional(),
    announcement: z.string().trim().max(500).nullable().optional(),
    tripDate: z.string().datetime().nullable().optional()
  }).refine((value) => Object.keys(value).length > 0).parse(req.body);
  const updatedTrip = await updateTripFirestore(req.params.id, body);
  await audit(admin.userId, 'TRIP_SETTINGS_UPDATED', 'Trip', req.params.id);
  res.json({ trip: updatedTrip });
}));

app.get('/api/admin/reports', adminOnly, asyncRoute(async (_req, res) => {
  const trip = await getFirstTrip();
  const reportsData = await getAdminReportsFirestore(trip?.id);
  res.json({ reports: reportsData.reports });
}));

app.get('/api/admin/reports/export', adminOnly, asyncRoute(async (req, res) => {
  if (req.query.format !== 'csv') throw new HttpError(400, 'Only CSV export is supported.');
  if (req.query.scope === 'summary') {
    const trip = await getFirstTrip();
    const { bookingStatuses, paymentStatuses, seatTotal, passengerTotal } = await getAdminReportsFirestore(trip?.id);
    const lines = [
      ['Report', 'Details'].map(csvCell).join(','),
      ['Booking status summary', bookingStatuses.map((item) => `${item.status}: ${item._count._all}`).join(', ')].map(csvCell).join(','),
      ['Manual payment status summary', paymentStatuses.map((item) => `${item.status}: ${item._count._all}`).join(', ')].map(csvCell).join(','),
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

  const fsPassengers = await getAdminPassengersFirestore({ page: 1, pageSize: 5000, q: q || '' });
  if (fsPassengers.total > 5000) {
    throw new HttpError(413, 'Passenger CSV exports are limited to 5,000 matching records. Narrow the search and try again.');
  }
  const lines = [
    ['Booking reference','Booking status','Submitted at','Passenger name','Email','Phone','Seat'].map(csvCell).join(','),
    ...fsPassengers.passengers.map((item) => [
      item.bookingReference,
      item.bookingStatus,
      item.createdAt instanceof Date ? item.createdAt.toISOString() : new Date(item.createdAt).toISOString(),
      item.name,
      item.email,
      item.phone,
      item.seatNumber
    ].map(csvCell).join(','))
  ];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="mk-journeys-passengers.csv"');
  res.send(lines.join('\r\n'));
}));

app.get('/api/admin/activity-logs', adminOnly, asyncRoute(async (req, res) => {
  const { page, pageSize } = listPaginationSchema.parse(req.query);
  const action = typeof req.query.action === 'string' ? req.query.action.trim() : null;
  const recordType = typeof req.query.recordType === 'string' ? req.query.recordType.trim() : null;
  const actorId = typeof req.query.actorId === 'string' ? req.query.actorId.trim() : null;

  const fsResult = await getAdminActivityLogsFirestore({
    page,
    pageSize,
    action,
    recordType,
    actorId
  });
  res.json(fsResult);
}));

app.get('/api/admin/whatsapp-notifications', adminOnly, asyncRoute(async (_req, res) => {
  const fsNotifications = await getAdminWhatsAppNotificationsFirestore({ limit: 500 });
  res.json({ notifications: fsNotifications });
}));

app.get('/api/admin/security', adminOnly, asyncRoute(async (req, res) => {
  const admin = req.admin || requiredUser(req);
  let profile = {
    id: admin.uid,
    name: admin.name || 'Administrator',
    email: admin.email || '',
    phone: ''
  };

  if (firestore) {
    try {
      const docSnap = await firestore.collection('admins').doc(admin.uid).get();
      if (docSnap.exists) {
        const d = docSnap.data();
        profile = {
          id: admin.uid,
          name: d.name || admin.name || 'Administrator',
          email: d.email || admin.email || '',
          phone: d.phone || ''
        };
      }
    } catch {}
  }

  res.json({
    profile,
    sessions: [{
      id: 'firebase-admin-session',
      current: true,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + config.sessionTtlHours * 3600000).toISOString()
    }],
    loginHistory: [],
    capabilities: {
      sessionTimeoutHours: 1,
      twoFactorAuthentication: false,
      failedLoginHistory: false
    }
  });
}));

app.post('/api/admin/security/password', adminOnly, asyncRoute(async (req, res) => {
  const admin = req.admin || requiredUser(req);
  const body = z.object({
    currentPassword: z.string().min(1).max(128).optional(),
    newPassword: passwordSchema,
    confirmPassword: z.string().min(1).max(128)
  }).refine((value) => value.newPassword === value.confirmPassword, {
    path: ['confirmPassword'],
    message: 'Passwords do not match.'
  }).parse(req.body);

  if (!auth) throw new HttpError(503, 'Authentication service is unavailable.');
  await auth.updateUser(admin.uid, { password: body.newPassword });
  await auth.revokeRefreshTokens(admin.uid);
  res.json({ changed: true });
}));

app.delete('/api/admin/security/sessions/:id', adminOnly, asyncRoute(async (req, res) => {
  const admin = req.admin || requiredUser(req);
  if (!auth) throw new HttpError(503, 'Authentication service is unavailable.');
  await auth.revokeRefreshTokens(admin.uid);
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
  let updates;
  if ('bookingAnnouncement' in submitted) {
    updates = {
      ...(submitted.whatsappPhone !== undefined ? { whatsappPhone: submitted.whatsappPhone } : {}),
      ...(submitted.bookingAnnouncement !== undefined ? { announcementMessage: submitted.bookingAnnouncement } : {})
    };
  } else {
    updates = submitted;
  }
  const settings = adminSettingsSchema.parse({ ...previous, ...updates });
  const savedSettings = await updateAdminSettingsFirestore(settings);
  await audit(admin.userId, 'SETTINGS_UPDATED', 'AppSetting', 'business');
  res.json({ saved: true, settings: savedSettings });
}));

app.use((_req, _res, next) => next(new HttpError(404, 'Endpoint not found.')));
app.use((error, req, res, _next) => {
  if (error instanceof z.ZodError) {
    res.status(400).json({ message: 'Please check the submitted information.', errors: error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message })) });
    return;
  }
  if (error && (error.type === 'entity.parse.failed' || (error instanceof SyntaxError && error.status === 400))) {
    res.status(400).json({ message: 'Invalid JSON request body.' });
    return;
  }
  if (error && (error.type === 'entity.too.large' || error.status === 413)) {
    res.status(413).json({ message: 'Request payload is too large.' });
    return;
  }
  if (error instanceof HttpError && ((error.status >= 400 && error.status < 500) || error.status === 503)) {
    res.status(error.status).json({ message: error.message });
    return;
  }
  if (error && typeof error.status === 'number' && error.status >= 400 && error.status < 500) {
    res.status(error.status).json({ message: 'The request could not be processed.' });
    return;
  }
  const errorName = error instanceof Error ? error.name : 'UnknownError';
  const rawErrorCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
  const errorCode = rawErrorCode && /^[A-Z0-9_-]{1,32}$/i.test(rawErrorCode) ? rawErrorCode : undefined;
  const routePath = req.route?.path;
  const route = typeof routePath === 'string' && routePath.startsWith('/api/') ? routePath : undefined;
  console.error('Unhandled API error.', {
    name: errorName,
    ...(errorCode ? { code: errorCode } : {}),
    method: req.method,
    ...(route ? { route } : {})
  });
  res.status(500).json({ message: 'The service could not complete this request.' });
});

export { app };
