import { z } from 'zod';
import { config } from './config.js';

export const CANONICAL_TRIP_ID = 'a08c8a08-484f-49c9-9b22-3933b7240e5b';

export const emailSchema = z.string().trim().email().max(254).transform((value) => value.toLowerCase());
export const phoneSchema = z.string().trim().regex(/^[+\d][\d\s()-]{6,19}$/, 'Enter a valid phone number.');
export const passwordSchema = z.string().min(12).max(128);
export const emptyOrEmailSchema = z.union([z.literal(''), emailSchema]);
export const emptyOrPhoneSchema = z.union([z.literal(''), phoneSchema]);

export const adminSettingsSchema = z.object({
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
  maxConcurrentLocksPerUser: z.number().int().min(1).max(21).default(6),
  seatLockMinutes: z.number().int().min(1).max(30),
  pendingBookingExpiryMinutes: z.number().int().min(15).max(1440).default(120),
  allowCancellationRequests: z.boolean(),
  cancellationPolicy: z.string().trim().max(500),
  ticketFooter: z.string().trim().max(180)
}).strict();

export const adminSettingsDocumentSchema = adminSettingsSchema.extend({
  createdAt: z.any().optional(),
  updatedAt: z.any().optional(),
  createdByUid: z.string().optional(),
  updatedByUid: z.string().optional()
});

export const defaultAdminSettings = {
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
  maxConcurrentLocksPerUser: 6,
  seatLockMinutes: 5,
  pendingBookingExpiryMinutes: 120,
  allowCancellationRequests: true,
  cancellationPolicy: 'Cancellation requests are reviewed by the MK JOURNEYS team.',
  ticketFooter: 'Scan the QR code to verify your ticket'
};

export const SEAT_COORDINATES = [
  [24.6, 33.9], [37.1, 33.9], [63.4, 33.9], [76, 33.9],
  [23.8, 43.2], [37.2, 43.2], [63.5, 43.2], [76.2, 43.2],
  [23.7, 52.5], [37.2, 52.5], [63.5, 52.5], [76.5, 52.5],
  [23.5, 61.8], [37, 61.8], [63.7, 61.8], [77, 61.8],
  [19.7, 77.1], [34.8, 77.1], [50, 77.1], [65.2, 77.1], [80.3, 77.1]
];

export const SEAT_LAYOUT = SEAT_COORDINATES.map(([x, y], index) => {
  const number = index + 1;
  const rear = number >= 17;
  const positionInRow = (number - 1) % 4;
  const side = rear
    ? number < 19 ? 'left' : number === 19 ? 'center' : 'right'
    : positionInRow < 2 ? 'left' : 'right';
  const type = rear
    ? number === 19 ? 'center' : 'rear'
    : positionInRow === 0 || positionInRow === 3 ? 'window' : 'aisle';
  return {
    id: number,
    number,
    row: rear ? 5 : Math.ceil(number / 4),
    side,
    type,
    x,
    y,
    width: 12.2,
    height: 9.2
  };
});
