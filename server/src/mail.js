import nodemailer from 'nodemailer';
import { config, hasMailConfiguration } from './config.js';

let cachedTransporter = null;

export function getTransporter() {
  if (!hasMailConfiguration) throw new Error('Email delivery is not configured.');
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpSecure,
      requireTLS: !config.smtpSecure,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
      auth: config.smtpUser ? { user: config.smtpUser, pass: config.smtpPassword } : undefined
    });
  }
  return cachedTransporter;
}

export function resetMailTransporter() {
  cachedTransporter = null;
}

export async function verifySmtpConnection() {
  if (!hasMailConfiguration) {
    return { success: false, error: 'Email delivery is not configured.' };
  }
  try {
    const transport = getTransporter();
    await transport.verify();
    return { success: true };
  } catch (error) {
    const rawCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
    const code = rawCode && /^[A-Z0-9_]{1,32}$/.test(rawCode) ? rawCode : 'ECONNECTION';
    console.error('SMTP connection verification failed.', { purpose: 'smtp-verify', code });
    return { success: false, error: code };
  }
}

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character] || character);
}

function formatBookingDate(dateInput) {
  try {
    const d = dateInput instanceof Date ? dateInput : new Date(dateInput || Date.now());
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: config.timeZone || 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'short'
    }).format(d);
  } catch {
    return new Date().toISOString();
  }
}

/**
 * In-Memory Booking Email Deduplication Store
 *
 * STRATEGY:
 * Tracks recent email dispatches by key (`booking:${reference}:${recipientType}`) to prevent
 * duplicate email sends during transient retries, concurrent duplicate triggers, or rapid double-submissions.
 *
 * ARCHITECTURAL LIMITATIONS:
 * 1. Ephemeral memory: Cache is cleared on process restarts or server crashes.
 * 2. Process-local: Multi-instance or horizontally scaled server environments do not share
 *    this in-memory state. If a request hits a different container/node, this cache cannot suppress it.
 * 3. Scope: This provides the safest practical duplicate suppression strictly without altering
 *    the Firestore database schema or creating extra database write operations.
 */
const sentEmailKeys = new Map();
const inFlightEmailKeys = new Set();
const DEDUPE_TTL_MS = 60 * 60 * 1000; // 1 hour TTL
const MAX_DEDUPE_ENTRIES = 2000;

function cleanupDedupeMap() {
  const now = Date.now();
  for (const [key, timestamp] of sentEmailKeys.entries()) {
    if (now - timestamp > DEDUPE_TTL_MS) {
      sentEmailKeys.delete(key);
    }
  }
  if (sentEmailKeys.size > MAX_DEDUPE_ENTRIES) {
    const excess = sentEmailKeys.size - MAX_DEDUPE_ENTRIES;
    const keysToDelete = Array.from(sentEmailKeys.keys()).slice(0, excess);
    for (const k of keysToDelete) {
      sentEmailKeys.delete(k);
    }
  }
}

export function isDuplicateEmail(dedupeKey) {
  if (inFlightEmailKeys.has(dedupeKey)) return true;
  const timestamp = sentEmailKeys.get(dedupeKey);
  if (!timestamp) return false;
  if (Date.now() - timestamp > DEDUPE_TTL_MS) {
    sentEmailKeys.delete(dedupeKey);
    return false;
  }
  return true;
}

export function markEmailInFlight(dedupeKey) {
  inFlightEmailKeys.add(dedupeKey);
}

export function unmarkEmailInFlight(dedupeKey) {
  inFlightEmailKeys.delete(dedupeKey);
}

export function markEmailSent(dedupeKey) {
  inFlightEmailKeys.delete(dedupeKey);
  sentEmailKeys.set(dedupeKey, Date.now());
  cleanupDedupeMap();
}

export function clearSentEmailKeysForTesting() {
  sentEmailKeys.clear();
  inFlightEmailKeys.clear();
}

function brandedTemplate(title, intro, buttonLabel, href, expiry) {
  const safeHref = escapeHtml(href);
  return `<!doctype html>
<html lang="en">
  <body style="margin:0;background:#080d1b;color:#e8edf7;font-family:Arial,sans-serif">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#080d1b;padding:36px 16px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#111a2b;border:1px solid #26334b;border-radius:16px">
          <tr><td style="padding:32px">
            <p style="margin:0 0 24px;color:#f48c06;font-size:14px;letter-spacing:2px;font-weight:bold">MK JOURNEYS</p>
            <h1 style="margin:0 0 16px;color:#fff;font-size:25px;font-weight:400">${escapeHtml(title)}</h1>
            <p style="margin:0 0 24px;color:#c2cada;line-height:1.6">${escapeHtml(intro)}</p>
            <p style="margin:0 0 24px"><a href="${safeHref}" style="display:inline-block;padding:13px 20px;background:#f48c06;border-radius:8px;color:#101522;text-decoration:none;font-weight:bold">${escapeHtml(buttonLabel)}</a></p>
            <p style="margin:0;color:#9aa7bc;font-size:13px;line-height:1.6">${escapeHtml(expiry)} If you did not request this, you can ignore this email.</p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
}

function buildCustomerBookingEmailHtml({
  customerName,
  reference,
  formattedDate,
  sortedSeats,
  passengerCount,
  passengers
}) {
  const passengerRows = passengers.map((p) => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #26334b;color:#e8edf7;font-size:14px">Seat ${escapeHtml(p.seatNumber)}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #26334b;color:#e8edf7;font-size:14px">${escapeHtml(p.name || p.fullName || 'Passenger')}</td>
    </tr>
  `).join('');

  return `<!doctype html>
<html lang="en">
  <body style="margin:0;background:#080d1b;color:#e8edf7;font-family:Arial,sans-serif">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#080d1b;padding:36px 16px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#111a2b;border:1px solid #26334b;border-radius:16px;text-align:left">
          <tr><td style="padding:32px">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:20px">
              <span style="color:#f48c06;font-size:14px;letter-spacing:2px;font-weight:bold">MK JOURNEYS</span>
              <span style="display:inline-block;padding:4px 10px;background:rgba(244,140,6,0.15);border:1px solid rgba(244,140,6,0.4);border-radius:6px;color:#f48c06;font-size:12px;font-weight:bold">PENDING APPROVAL</span>
            </div>
            <h1 style="margin:0 0 16px;color:#ffffff;font-size:24px;font-weight:600">Booking Request Received</h1>
            <p style="margin:0 0 20px;color:#c2cada;line-height:1.6;font-size:15px">
              Dear ${escapeHtml(customerName)},<br>
              We have received your booking request for MK JOURNEYS. Your seats are temporarily reserved while our team reviews your submission.
            </p>

            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0d1524;border:1px solid #26334b;border-radius:10px;margin-bottom:24px;padding:16px">
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px;width:40%">Booking Reference:</td>
                <td style="padding:6px 0;color:#ffffff;font-size:14px;font-weight:bold">${escapeHtml(reference)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Submission Date:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(formattedDate)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Selected Seats:</td>
                <td style="padding:6px 0;color:#f48c06;font-size:14px;font-weight:bold">${escapeHtml(sortedSeats)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Passenger Count:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(passengerCount)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Booking Status:</td>
                <td style="padding:6px 0;color:#f48c06;font-size:13px;font-weight:bold">PENDING</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Payment Status:</td>
                <td style="padding:6px 0;color:#f48c06;font-size:13px;font-weight:bold">PENDING VERIFICATION</td>
              </tr>
            </table>

            <h3 style="margin:0 0 12px;color:#ffffff;font-size:16px;font-weight:600">Passenger Information</h3>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:24px">
              <thead>
                <tr style="background:#172236">
                  <th style="padding:8px 12px;color:#9aa7bc;font-size:12px;text-align:left;border-bottom:1px solid #26334b">Seat</th>
                  <th style="padding:8px 12px;color:#9aa7bc;font-size:12px;text-align:left;border-bottom:1px solid #26334b">Passenger Name</th>
                </tr>
              </thead>
              <tbody>
                ${passengerRows}
              </tbody>
            </table>

            <div style="background:#1b253b;border-left:4px solid #f48c06;padding:16px;border-radius:4px;margin-bottom:24px">
              <p style="margin:0;color:#e8edf7;font-size:13px;line-height:1.6">
                <strong>Important Notice:</strong> This request is <strong>NOT</strong> a confirmed travel ticket. Your booking is awaiting payment verification and administrative approval. Once approved, your official MK JOURNEYS digital ticket will be issued.
              </p>
            </div>

            <p style="margin:0;color:#9aa7bc;font-size:13px;line-height:1.6">
              Need assistance? Contact us at <a href="mailto:mkjourneysofficial@gmail.com" style="color:#f48c06;text-decoration:none">mkjourneysofficial@gmail.com</a>.
            </p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
}

function getPassengerPhone(p) {
  if (p && typeof p.phone === 'string' && p.phone.trim()) return p.phone.trim();
  if (p && typeof p.mobile === 'string' && p.mobile.trim()) return p.mobile.trim();
  return 'Not provided';
}

function buildAdminBookingEmailHtml({
  reference,
  formattedDate,
  customerName,
  customerEmail,
  customerPhone,
  sortedSeats,
  passengerCount,
  passengers,
  adminDashboardUrl
}) {
  const safeAdminUrl = escapeHtml(adminDashboardUrl);
  const passengerRows = passengers.map((p) => {
    const seat = escapeHtml(p.seatNumber ?? 'N/A');
    const name = escapeHtml(p.name || p.fullName || 'Passenger');
    const phone = escapeHtml(getPassengerPhone(p));
    return `
    <tr>
      <td style="padding:10px 12px;border-bottom:1px solid #26334b;color:#f48c06;font-size:14px;font-weight:bold">Seat ${seat}</td>
      <td style="padding:10px 12px;border-bottom:1px solid #26334b;color:#e8edf7;font-size:14px">${name}</td>
      <td style="padding:10px 12px;border-bottom:1px solid #26334b;color:#e8edf7;font-size:14px">${phone}</td>
    </tr>
  `;
  }).join('');

  return `<!doctype html>
<html lang="en">
  <body style="margin:0;background:#080d1b;color:#e8edf7;font-family:Arial,sans-serif">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#080d1b;padding:36px 16px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#111a2b;border:1px solid #26334b;border-radius:16px;text-align:left">
          <tr><td style="padding:32px">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:20px">
              <span style="color:#f48c06;font-size:14px;letter-spacing:2px;font-weight:bold">MK JOURNEYS &bull; ADMIN</span>
              <span style="display:inline-block;padding:4px 10px;background:rgba(244,140,6,0.15);border:1px solid rgba(244,140,6,0.4);border-radius:6px;color:#f48c06;font-size:12px;font-weight:bold">ACTION REQUIRED</span>
            </div>
            <h1 style="margin:0 0 16px;color:#ffffff;font-size:24px;font-weight:600">New Booking Request</h1>
            <p style="margin:0 0 20px;color:#c2cada;line-height:1.6;font-size:15px">
              A new booking request has been submitted and requires payment verification and administrative review.
            </p>

            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0d1524;border:1px solid #26334b;border-radius:10px;margin-bottom:24px;padding:16px">
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px;width:40%">Booking Reference:</td>
                <td style="padding:6px 0;color:#ffffff;font-size:14px;font-weight:bold">${escapeHtml(reference)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Submission Time:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(formattedDate)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Customer Name:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(customerName)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Customer Email:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(customerEmail)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Customer Phone:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(customerPhone)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Selected Seats:</td>
                <td style="padding:6px 0;color:#f48c06;font-size:14px;font-weight:bold">${escapeHtml(sortedSeats)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Passenger Count:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(passengerCount)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Booking Status:</td>
                <td style="padding:6px 0;color:#f48c06;font-size:13px;font-weight:bold">PENDING</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Payment Status:</td>
                <td style="padding:6px 0;color:#f48c06;font-size:13px;font-weight:bold">PENDING</td>
              </tr>
            </table>

            <h3 style="margin:0 0 12px;color:#ffffff;font-size:16px;font-weight:600">Passenger Details</h3>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:24px">
              <thead>
                <tr style="background:#172236">
                  <th style="padding:8px 12px;color:#9aa7bc;font-size:12px;text-align:left;border-bottom:1px solid #26334b">Seat</th>
                  <th style="padding:8px 12px;color:#9aa7bc;font-size:12px;text-align:left;border-bottom:1px solid #26334b">Passenger Name</th>
                  <th style="padding:8px 12px;color:#9aa7bc;font-size:12px;text-align:left;border-bottom:1px solid #26334b">Mobile</th>
                </tr>
              </thead>
              <tbody>
                ${passengerRows}
              </tbody>
            </table>

            <div style="margin:0 0 24px;text-align:center">
              <a href="${safeAdminUrl}" style="display:inline-block;padding:13px 24px;background:#f48c06;border-radius:8px;color:#101522;text-decoration:none;font-weight:bold;font-size:14px">
                Open Admin Dashboard
              </a>
            </div>

            <p style="margin:0;color:#9aa7bc;font-size:13px;line-height:1.6;text-align:center">
              Direct Link: <a href="${safeAdminUrl}" style="color:#f48c06;text-decoration:none">${safeAdminUrl}</a>
            </p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
}

function buildCustomerBookingConfirmedEmailHtml({
  customerName,
  reference,
  formattedDate,
  sortedSeats,
  passengerCount,
  passengers,
  ticketUrl,
  previewUrl,
  downloadUrl
}) {
  const safeTicketUrl = escapeHtml(ticketUrl);
  const safePreviewUrl = escapeHtml(previewUrl);
  const safeDownloadUrl = escapeHtml(downloadUrl);

  const passengerRows = passengers.map((p) => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #26334b;color:#e8edf7;font-size:14px">Seat ${escapeHtml(p.seatNumber)}</td>
      <td style="padding:8px 12px;border-bottom:1px solid #26334b;color:#e8edf7;font-size:14px">${escapeHtml(p.name || p.fullName || 'Passenger')}</td>
    </tr>
  `).join('');

  return `<!doctype html>
<html lang="en">
  <body style="margin:0;background:#080d1b;color:#e8edf7;font-family:Arial,sans-serif">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#080d1b;padding:36px 16px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#111a2b;border:1px solid #26334b;border-radius:16px;text-align:left">
          <tr><td style="padding:32px">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:20px">
              <span style="color:#f48c06;font-size:14px;letter-spacing:2px;font-weight:bold">MK JOURNEYS</span>
              <span style="display:inline-block;padding:4px 10px;background:rgba(16,185,129,0.15);border:1px solid rgba(16,185,129,0.4);border-radius:6px;color:#10b981;font-size:12px;font-weight:bold">CONFIRMED &amp; ISSUED</span>
            </div>
            <h1 style="margin:0 0 16px;color:#ffffff;font-size:24px;font-weight:600">Booking Confirmed!</h1>
            <p style="margin:0 0 20px;color:#c2cada;line-height:1.6;font-size:15px">
              Dear ${escapeHtml(customerName)},<br>
              Great news! Your booking has been officially approved and your payment verified. Your travel ticket is now active and ready.
            </p>

            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0d1524;border:1px solid #26334b;border-radius:10px;margin-bottom:24px;padding:16px">
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px;width:40%">Booking Reference:</td>
                <td style="padding:6px 0;color:#ffffff;font-size:14px;font-weight:bold">${escapeHtml(reference)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Confirmation Date:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(formattedDate)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Booking Status:</td>
                <td style="padding:6px 0;color:#10b981;font-size:13px;font-weight:bold">CONFIRMED</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Payment Status:</td>
                <td style="padding:6px 0;color:#10b981;font-size:13px;font-weight:bold">VERIFIED</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Confirmed Seats:</td>
                <td style="padding:6px 0;color:#f48c06;font-size:14px;font-weight:bold">${escapeHtml(sortedSeats)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Total Passengers:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(passengerCount)}</td>
              </tr>
            </table>

            <h3 style="margin:0 0 12px;color:#ffffff;font-size:16px;font-weight:600">Passenger Seat Assignments</h3>
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-bottom:24px">
              <thead>
                <tr style="background:#172236">
                  <th style="padding:8px 12px;color:#9aa7bc;font-size:12px;text-align:left;border-bottom:1px solid #26334b">Seat</th>
                  <th style="padding:8px 12px;color:#9aa7bc;font-size:12px;text-align:left;border-bottom:1px solid #26334b">Passenger Name</th>
                </tr>
              </thead>
              <tbody>
                ${passengerRows}
              </tbody>
            </table>

            <div style="background:#132034;border:1px solid #26334b;border-radius:12px;padding:20px;text-align:center;margin-bottom:24px">
              <p style="margin:0 0 16px;color:#ffffff;font-size:15px;font-weight:600">Access Your Official Ticket</p>
              <a href="${safeTicketUrl}" style="display:inline-block;padding:12px 24px;background:#f48c06;border-radius:8px;color:#101522;text-decoration:none;font-weight:bold;font-size:14px;margin-bottom:12px">
                View Booking &amp; Ticket
              </a>
              <div style="font-size:13px;color:#9aa7bc">
                <a href="${safeDownloadUrl}" style="color:#f48c06;text-decoration:none;margin-right:16px">Download PDF Ticket</a>
                <a href="${safePreviewUrl}" style="color:#f48c06;text-decoration:none">Preview Ticket</a>
              </div>
              <p style="margin:12px 0 0;color:#9aa7bc;font-size:12px">
                Note: Sign in with your customer account to download or view your digital boarding pass.
              </p>
            </div>

            <p style="margin:0;color:#9aa7bc;font-size:13px;line-height:1.6">
              Have questions about your journey? Contact us anytime at <a href="mailto:mkjourneysofficial@gmail.com" style="color:#f48c06;text-decoration:none">mkjourneysofficial@gmail.com</a>.
            </p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
}

function buildCustomerBookingCancelledEmailHtml({
  customerName,
  reference,
  formattedDate,
  sortedSeats,
  refundStatement
}) {
  return `<!doctype html>
<html lang="en">
  <body style="margin:0;background:#080d1b;color:#e8edf7;font-family:Arial,sans-serif">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#080d1b;padding:36px 16px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#111a2b;border:1px solid #26334b;border-radius:16px;text-align:left">
          <tr><td style="padding:32px">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:20px">
              <span style="color:#f48c06;font-size:14px;letter-spacing:2px;font-weight:bold">MK JOURNEYS</span>
              <span style="display:inline-block;padding:4px 10px;background:rgba(239,68,68,0.15);border:1px solid rgba(239,68,68,0.4);border-radius:6px;color:#ef4444;font-size:12px;font-weight:bold">CANCELLED</span>
            </div>
            <h1 style="margin:0 0 16px;color:#ffffff;font-size:24px;font-weight:600">Booking Cancelled</h1>
            <p style="margin:0 0 20px;color:#c2cada;line-height:1.6;font-size:15px">
              Dear ${escapeHtml(customerName)},<br>
              Your booking with reference <strong>${escapeHtml(reference)}</strong> has been cancelled.
            </p>

            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0d1524;border:1px solid #26334b;border-radius:10px;margin-bottom:24px;padding:16px">
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px;width:40%">Booking Reference:</td>
                <td style="padding:6px 0;color:#ffffff;font-size:14px;font-weight:bold">${escapeHtml(reference)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Cancellation Date:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(formattedDate)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Booking Status:</td>
                <td style="padding:6px 0;color:#ef4444;font-size:13px;font-weight:bold">CANCELLED</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Released Seats:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(sortedSeats)}</td>
              </tr>
            </table>

            <div style="background:#1b253b;border-left:4px solid #f48c06;padding:16px;border-radius:4px;margin-bottom:24px">
              <p style="margin:0;color:#e8edf7;font-size:13px;line-height:1.6">
                <strong>Refund Information:</strong> ${escapeHtml(refundStatement)}
              </p>
            </div>

            <p style="margin:0;color:#9aa7bc;font-size:13px;line-height:1.6">
              If you have any questions or require further assistance, please contact us at <a href="mailto:mkjourneysofficial@gmail.com" style="color:#f48c06;text-decoration:none">mkjourneysofficial@gmail.com</a>.
            </p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
}

function buildCustomerBookingRejectedEmailHtml({
  customerName,
  reference,
  formattedDate,
  sortedSeats
}) {
  return `<!doctype html>
<html lang="en">
  <body style="margin:0;background:#080d1b;color:#e8edf7;font-family:Arial,sans-serif">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#080d1b;padding:36px 16px">
      <tr><td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#111a2b;border:1px solid #26334b;border-radius:16px;text-align:left">
          <tr><td style="padding:32px">
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:20px">
              <span style="color:#f48c06;font-size:14px;letter-spacing:2px;font-weight:bold">MK JOURNEYS</span>
              <span style="display:inline-block;padding:4px 10px;background:rgba(239,68,68,0.15);border:1px solid rgba(239,68,68,0.4);border-radius:6px;color:#ef4444;font-size:12px;font-weight:bold">REQUEST NOT APPROVED</span>
            </div>
            <h1 style="margin:0 0 16px;color:#ffffff;font-size:24px;font-weight:600">Booking Request Update</h1>
            <p style="margin:0 0 20px;color:#c2cada;line-height:1.6;font-size:15px">
              Dear ${escapeHtml(customerName)},<br>
              We regret to inform you that your booking request with reference <strong>${escapeHtml(reference)}</strong> could not be approved.
            </p>

            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#0d1524;border:1px solid #26334b;border-radius:10px;margin-bottom:24px;padding:16px">
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px;width:40%">Booking Reference:</td>
                <td style="padding:6px 0;color:#ffffff;font-size:14px;font-weight:bold">${escapeHtml(reference)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Date:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(formattedDate)}</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Booking Status:</td>
                <td style="padding:6px 0;color:#ef4444;font-size:13px;font-weight:bold">REJECTED</td>
              </tr>
              <tr>
                <td style="padding:6px 0;color:#9aa7bc;font-size:13px">Seats:</td>
                <td style="padding:6px 0;color:#e8edf7;font-size:13px">${escapeHtml(sortedSeats)} (Released)</td>
              </tr>
            </table>

            <div style="background:#1b253b;border-left:4px solid #ef4444;padding:16px;border-radius:4px;margin-bottom:24px">
              <p style="margin:0;color:#e8edf7;font-size:13px;line-height:1.6">
                All selected seats have been released back to general availability. If you attempted payment, please reach out to our team with your reference details for immediate verification and resolution.
              </p>
            </div>

            <p style="margin:0;color:#9aa7bc;font-size:13px;line-height:1.6">
              For any queries, please contact our support team at <a href="mailto:mkjourneysofficial@gmail.com" style="color:#f48c06;text-decoration:none">mkjourneysofficial@gmail.com</a>.
            </p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
}

async function deliver(options, purpose) {
  try {
    await getTransporter().sendMail(options);
  } catch (error) {
    const rawCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
    const code = rawCode && /^[A-Z0-9_]{1,32}$/.test(rawCode) ? rawCode : undefined;
    console.error('Email delivery failed.', { purpose, ...(code ? { code } : {}) });
    throw new Error('Email delivery failed. Please try again later.');
  }
}

export async function sendCustomerBookingEmail(booking) {
  if (!hasMailConfiguration) {
    return { success: false, reason: 'unconfigured' };
  }
  const dedupeKey = `booking:${booking.reference}:customer_acknowledgement`;
  if (isDuplicateEmail(dedupeKey)) {
    return { success: false, reason: 'duplicate_suppressed' };
  }
  const customerEmail = booking.customerEmail?.trim();
  if (!customerEmail || !customerEmail.includes('@')) {
    console.warn('Customer booking email skipped: missing or invalid email address.', { reference: booking.reference });
    return { success: false, reason: 'missing_email' };
  }

  markEmailInFlight(dedupeKey);
  try {
    const formattedDate = formatBookingDate(booking.createdAt);
    const sortedSeats = (booking.seats || []).slice().sort((a, b) => a - b).join(', ');
    const passengerList = (booking.passengers || []).map((p) => `Seat ${p.seatNumber}: ${p.name || p.fullName || 'Passenger'}`).join(', ');
    const passengerCount = (booking.passengers || []).length || (booking.seats || []).length;
    const reference = booking.reference;
    const customerName = booking.customerName || 'Valued Customer';

    const subject = `MK JOURNEYS — Booking Request Received [Ref: ${reference}]`;
    const text = [
      `Dear ${customerName},`,
      ``,
      `We have received your booking request for MK JOURNEYS.`,
      ``,
      `Booking Details:`,
      `- Reference: ${reference}`,
      `- Date: ${formattedDate}`,
      `- Selected Seats: ${sortedSeats}`,
      `- Passenger Count: ${passengerCount}`,
      `- Passengers: ${passengerList}`,
      `- Booking Status: PENDING`,
      `- Payment Status: PENDING`,
      ``,
      `IMPORTANT NOTICE:`,
      `Your seats are currently reserved. Please note that this is a booking request and is NOT a confirmed ticket.`,
      `Our administrative team will review your payment details and issue your official travel ticket once approved.`,
      ``,
      `For any questions or support, please contact us at mkjourneysofficial@gmail.com.`,
      ``,
      `Thank you for choosing MK JOURNEYS.`
    ].join('\n');

    const html = buildCustomerBookingEmailHtml({
      customerName,
      reference,
      formattedDate,
      sortedSeats,
      passengerCount,
      passengers: booking.passengers || []
    });

    const info = await getTransporter().sendMail({
      from: config.mailFrom,
      to: customerEmail,
      subject,
      text,
      html
    });

    markEmailSent(dedupeKey);
    return { success: true, messageId: info?.messageId };
  } catch (error) {
    unmarkEmailInFlight(dedupeKey);
    const rawCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
    const code = rawCode && /^[A-Z0-9_]{1,32}$/.test(rawCode) ? rawCode : 'DELIVERY_FAILED';
    console.error('Customer booking email delivery failed.', { purpose: 'customer-booking-acknowledgement', reference: booking.reference, code });
    return { success: false, error: code };
  }
}

export async function sendAdminBookingEmail(booking) {
  if (!hasMailConfiguration) {
    return { success: false, reason: 'unconfigured' };
  }
  const dedupeKey = `booking:${booking.reference}:admin_notification`;
  if (isDuplicateEmail(dedupeKey)) {
    return { success: false, reason: 'duplicate_suppressed' };
  }
  const adminEmail = config.adminEmail || 'mkjourneysofficial@gmail.com';

  markEmailInFlight(dedupeKey);
  try {
    const formattedDate = formatBookingDate(booking.createdAt);
    const sortedSeats = (booking.seats || []).slice().sort((a, b) => a - b).join(', ');
    const passengerCount = (booking.passengers || []).length || (booking.seats || []).length;
    const reference = booking.reference;
    const customerName = booking.customerName || 'Customer';
    const customerEmail = booking.customerEmail || 'Not provided';
    const customerPhone = booking.customerPhone || 'Not provided';
    const adminDashboardUrl = new URL('/admin', config.publicAppUrl || 'http://localhost:5173').toString();

    const passengerDetailsSections = (booking.passengers || []).map((p, index) => [
      `Passenger ${index + 1}`,
      `- Name: ${p.name || p.fullName || 'Passenger'}`,
      `- Seat: ${p.seatNumber ?? 'N/A'}`,
      `- Mobile: ${getPassengerPhone(p)}`
    ].join('\n')).join('\n\n');

    const subject = `New Booking Request — ${reference} | MK JOURNEYS`;
    const text = [
      `New Booking Request Received`,
      ``,
      `Booking Reference: ${reference}`,
      `Submission Time: ${formattedDate}`,
      `Customer Name: ${customerName}`,
      `Customer Email: ${customerEmail}`,
      `Customer Phone: ${customerPhone}`,
      `Selected Seats: ${sortedSeats}`,
      `Passenger Count: ${passengerCount}`,
      `Booking Status: PENDING`,
      `Payment Status: PENDING`,
      ``,
      `Passenger Details:`,
      ``,
      passengerDetailsSections || 'No passengers listed',
      ``,
      `ACTION REQUIRED:`,
      `This booking is currently PENDING and requires administrative review and payment verification.`,
      `Review and manage this booking in the Admin Dashboard: ${adminDashboardUrl}`,
      ``,
      `MK JOURNEYS Automated System`
    ].join('\n');

    const html = buildAdminBookingEmailHtml({
      reference,
      formattedDate,
      customerName,
      customerEmail,
      customerPhone,
      sortedSeats,
      passengerCount,
      passengers: booking.passengers || [],
      adminDashboardUrl
    });

    const info = await getTransporter().sendMail({
      from: config.mailFrom,
      to: adminEmail,
      subject,
      text,
      html
    });

    markEmailSent(dedupeKey);
    return { success: true, messageId: info?.messageId };
  } catch (error) {
    unmarkEmailInFlight(dedupeKey);
    const rawCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
    const code = rawCode && /^[A-Z0-9_]{1,32}$/.test(rawCode) ? rawCode : 'DELIVERY_FAILED';
    console.error('Administrator booking email delivery failed.', { purpose: 'admin-booking-notification', reference: booking.reference, code });
    return { success: false, error: code };
  }
}

export async function sendNewBookingEmails(booking) {
  const [customerResult, adminResult] = await Promise.allSettled([
    sendCustomerBookingEmail(booking),
    sendAdminBookingEmail(booking)
  ]);

  return {
    customer: customerResult.status === 'fulfilled' ? customerResult.value : { success: false, error: customerResult.reason?.message || 'Failed' },
    admin: adminResult.status === 'fulfilled' ? adminResult.value : { success: false, error: adminResult.reason?.message || 'Failed' }
  };
}

export async function sendCustomerBookingConfirmedEmail(booking) {
  if (!hasMailConfiguration) {
    return { success: false, reason: 'unconfigured' };
  }
  const dedupeKey = `booking:${booking.reference}:customer_confirmed`;
  if (isDuplicateEmail(dedupeKey)) {
    return { success: false, reason: 'duplicate_suppressed' };
  }
  const customerEmail = booking.customerEmail?.trim();
  if (!customerEmail || !customerEmail.includes('@')) {
    console.warn('Customer booking confirmed email skipped: missing or invalid email address.', { reference: booking.reference });
    return { success: false, reason: 'missing_email' };
  }

  markEmailInFlight(dedupeKey);
  try {
    const formattedDate = formatBookingDate(new Date());
    const sortedSeats = (booking.seats || []).slice().sort((a, b) => a - b).join(', ');
    const passengerList = (booking.passengers || []).map((p) => `Seat ${p.seatNumber}: ${p.name || p.fullName || 'Passenger'}`).join(', ');
    const passengerCount = (booking.passengers || []).length || (booking.seats || []).length;
    const reference = booking.reference;
    const customerName = booking.customerName || 'Valued Customer';

    const ticketUrl = new URL(`/booking/${encodeURIComponent(reference)}`, config.publicAppUrl || 'http://localhost:5173').toString();
    const previewUrl = new URL(`/api/tickets/${encodeURIComponent(reference)}/preview`, config.publicAppUrl || 'http://localhost:5173').toString();
    const downloadUrl = new URL(`/api/tickets/${encodeURIComponent(reference)}/download`, config.publicAppUrl || 'http://localhost:5173').toString();

    const subject = `MK JOURNEYS — Booking Confirmed & Ticket Issued [Ref: ${reference}]`;
    const text = [
      `Dear ${customerName},`,
      ``,
      `Your booking with MK JOURNEYS is now CONFIRMED and your payment has been VERIFIED.`,
      ``,
      `Booking Details:`,
      `- Reference: ${reference}`,
      `- Status: CONFIRMED`,
      `- Payment: VERIFIED`,
      `- Confirmed Seats: ${sortedSeats}`,
      `- Total Passengers: ${passengerCount}`,
      `- Passengers: ${passengerList}`,
      ``,
      `Access your digital travel ticket:`,
      `- View Booking: ${ticketUrl}`,
      `- Download Ticket PDF: ${downloadUrl}`,
      `- Preview Ticket: ${previewUrl}`,
      ``,
      `Please note: You must sign in to your MK JOURNEYS account to access and download your official digital boarding pass.`,
      ``,
      `For any questions or support, contact us at mkjourneysofficial@gmail.com.`,
      ``,
      `Thank you for traveling with MK JOURNEYS!`
    ].join('\n');

    const html = buildCustomerBookingConfirmedEmailHtml({
      customerName,
      reference,
      formattedDate,
      sortedSeats,
      passengerCount,
      passengers: booking.passengers || [],
      ticketUrl,
      previewUrl,
      downloadUrl
    });

    const info = await getTransporter().sendMail({
      from: config.mailFrom,
      to: customerEmail,
      subject,
      text,
      html
    });

    markEmailSent(dedupeKey);
    return { success: true, messageId: info?.messageId };
  } catch (error) {
    unmarkEmailInFlight(dedupeKey);
    const rawCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
    const code = rawCode && /^[A-Z0-9_]{1,32}$/.test(rawCode) ? rawCode : 'DELIVERY_FAILED';
    console.error('Customer booking confirmed email delivery failed.', { purpose: 'customer-booking-confirmed', reference: booking.reference, code });
    return { success: false, error: code };
  }
}

export async function sendCustomerBookingCancelledEmail(booking) {
  if (!hasMailConfiguration) {
    return { success: false, reason: 'unconfigured' };
  }
  const dedupeKey = `booking:${booking.reference}:customer_cancelled`;
  if (isDuplicateEmail(dedupeKey)) {
    return { success: false, reason: 'duplicate_suppressed' };
  }
  const customerEmail = booking.customerEmail?.trim();
  if (!customerEmail || !customerEmail.includes('@')) {
    console.warn('Customer booking cancelled email skipped: missing or invalid email address.', { reference: booking.reference });
    return { success: false, reason: 'missing_email' };
  }

  markEmailInFlight(dedupeKey);
  try {
    const formattedDate = formatBookingDate(new Date());
    const sortedSeats = (booking.seats || []).slice().sort((a, b) => a - b).join(', ');
    const reference = booking.reference;
    const customerName = booking.customerName || 'Valued Customer';

    let refundStatement;
    const paymentStatus = booking.payment?.status;
    if (paymentStatus === 'REFUNDED') {
      refundStatement = 'Your payment has been successfully refunded.';
    } else if (paymentStatus === 'REFUND_PENDING') {
      refundStatement = 'Your payment refund is currently pending administrative review.';
    } else {
      refundStatement = 'If applicable, any eligible refund will be processed in accordance with our cancellation policy.';
    }

    const subject = `MK JOURNEYS — Booking Cancelled [Ref: ${reference}]`;
    const text = [
      `Dear ${customerName},`,
      ``,
      `Your booking with reference ${reference} has been cancelled.`,
      ``,
      `Details:`,
      `- Reference: ${reference}`,
      `- Status: CANCELLED`,
      `- Released Seats: ${sortedSeats}`,
      `- Refund Information: ${refundStatement}`,
      ``,
      `If you have any questions, please contact us at mkjourneysofficial@gmail.com.`
    ].join('\n');

    const html = buildCustomerBookingCancelledEmailHtml({
      customerName,
      reference,
      formattedDate,
      sortedSeats,
      refundStatement
    });

    const info = await getTransporter().sendMail({
      from: config.mailFrom,
      to: customerEmail,
      subject,
      text,
      html
    });

    markEmailSent(dedupeKey);
    return { success: true, messageId: info?.messageId };
  } catch (error) {
    unmarkEmailInFlight(dedupeKey);
    const rawCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
    const code = rawCode && /^[A-Z0-9_]{1,32}$/.test(rawCode) ? rawCode : 'DELIVERY_FAILED';
    console.error('Customer booking cancelled email delivery failed.', { purpose: 'customer-booking-cancelled', reference: booking.reference, code });
    return { success: false, error: code };
  }
}

export async function sendCustomerBookingRejectedEmail(booking) {
  if (!hasMailConfiguration) {
    return { success: false, reason: 'unconfigured' };
  }
  const dedupeKey = `booking:${booking.reference}:customer_rejected`;
  if (isDuplicateEmail(dedupeKey)) {
    return { success: false, reason: 'duplicate_suppressed' };
  }
  const customerEmail = booking.customerEmail?.trim();
  if (!customerEmail || !customerEmail.includes('@')) {
    console.warn('Customer booking rejected email skipped: missing or invalid email address.', { reference: booking.reference });
    return { success: false, reason: 'missing_email' };
  }

  markEmailInFlight(dedupeKey);
  try {
    const formattedDate = formatBookingDate(new Date());
    const sortedSeats = (booking.seats || []).slice().sort((a, b) => a - b).join(', ');
    const reference = booking.reference;
    const customerName = booking.customerName || 'Valued Customer';

    const subject = `MK JOURNEYS — Booking Request Update [Ref: ${reference}]`;
    const text = [
      `Dear ${customerName},`,
      ``,
      `We regret to inform you that your booking request with reference ${reference} could not be approved.`,
      ``,
      `Details:`,
      `- Reference: ${reference}`,
      `- Status: REJECTED`,
      `- Released Seats: ${sortedSeats}`,
      ``,
      `All selected seats have been released back to general availability. If you attempted payment, please contact our team at mkjourneysofficial@gmail.com with your reference details for immediate verification and resolution.`,
      ``,
      `Thank you for your understanding.`
    ].join('\n');

    const html = buildCustomerBookingRejectedEmailHtml({
      customerName,
      reference,
      formattedDate,
      sortedSeats
    });

    const info = await getTransporter().sendMail({
      from: config.mailFrom,
      to: customerEmail,
      subject,
      text,
      html
    });

    markEmailSent(dedupeKey);
    return { success: true, messageId: info?.messageId };
  } catch (error) {
    unmarkEmailInFlight(dedupeKey);
    const rawCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
    const code = rawCode && /^[A-Z0-9_]{1,32}$/.test(rawCode) ? rawCode : 'DELIVERY_FAILED';
    console.error('Customer booking rejected email delivery failed.', { purpose: 'customer-booking-rejected', reference: booking.reference, code });
    return { success: false, error: code };
  }
}

export async function sendVerificationEmail(to, token) {
  const link = new URL('/verify-email', config.publicAppUrl);
  link.searchParams.set('token', token);
  const url = link.toString();
  await deliver({
    from: config.mailFrom,
    to,
    subject: 'Verify your MK JOURNEYS account',
    text: `Verify your MK JOURNEYS account using this link: ${url}\nThis link expires in 24 hours. If you did not request this, you can ignore this email.`,
    html: brandedTemplate('Verify your account', 'Confirm your email address to activate your MK JOURNEYS account.', 'Verify email address', url, 'This link expires in 24 hours.')
  }, 'verification');
}

export async function sendPasswordResetEmail(to, token) {
  const link = new URL('/reset-password', config.publicAppUrl);
  link.searchParams.set('token', token);
  const url = link.toString();
  await deliver({
    from: config.mailFrom,
    to,
    subject: 'Reset your MK JOURNEYS password',
    text: `Reset your MK JOURNEYS password using this link: ${url}\nThis link expires in 30 minutes. If you did not request this, you can ignore this email.`,
    html: brandedTemplate('Reset your password', 'Use the secure link below to choose a new password for your account.', 'Reset password', url, 'This link expires in 30 minutes.')
  }, 'password-reset');
}
