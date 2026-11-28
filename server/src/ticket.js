import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { config } from './config.js';

/** Shared with the PDF generator so paper size always matches the layout. */
export const TICKET_PAGE_WIDTH_MM = 80;
const TICKET_BASE_HEIGHT_MM = 140; // one passenger
const TICKET_PASSENGER_ROW_MM = 16; // must equal .passenger height in print CSS
const TICKET_PASSENGER_ROW_PX = 58; // must match .passenger min-height + border on screen

let defaultTicketLogo;

export function clearTicketLogoCacheForTesting() {
  defaultTicketLogo = null;
}

export function resolveTicketLogoPath() {
  if (process.env.TICKET_LOGO_PATH) {
    if (existsSync(process.env.TICKET_LOGO_PATH)) {
      return process.env.TICKET_LOGO_PATH;
    }
    throw new Error('The default MK JOURNEYS ticket logo asset could not be found at candidate paths.');
  }

  const candidates = [
    process.env.LAMBDA_TASK_ROOT ? resolve(process.env.LAMBDA_TASK_ROOT, 'public/images/mk-journeys-logo.png') : null,
    resolve(process.cwd(), 'public/images/mk-journeys-logo.png'),
    resolve(process.cwd(), '../public/images/mk-journeys-logo.png'),
    resolve(process.cwd(), '../../public/images/mk-journeys-logo.png'),
    typeof __dirname !== 'undefined' ? resolve(__dirname, 'public/images/mk-journeys-logo.png') : null,
    typeof __dirname !== 'undefined' ? resolve(__dirname, '../public/images/mk-journeys-logo.png') : null,
    typeof __dirname !== 'undefined' ? resolve(__dirname, '../../public/images/mk-journeys-logo.png') : null
  ].filter(Boolean);

  const assetPath = candidates.find(existsSync);
  if (!assetPath) {
    throw new Error('The default MK JOURNEYS ticket logo asset could not be found at candidate paths.');
  }
  return assetPath;
}

export function getDefaultTicketLogoDataUrl() {
  if (!defaultTicketLogo) {
    defaultTicketLogo = (async () => {
      const assetPath = resolveTicketLogoPath();
      const image = await readFile(assetPath);
      return `data:image/png;base64,${image.toString('base64')}`;
    })();
  }
  return defaultTicketLogo;
}

export function getTicketPageHeightMm(passengerCount) {
  const extra = Math.max(0, passengerCount - 1);
  return TICKET_BASE_HEIGHT_MM + extra * TICKET_PASSENGER_ROW_MM;
}

export function formatTicketDateTime(date) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: config.timeZone,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZoneName: 'short'
  }).format(date);
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char] || char);
}

function sanitizeImageDataUrl(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(text) ? text : '';
}

function sanitizeTicketLinkUrl(value, fallback = '#') {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return fallback;
  if (text.startsWith('/') && !text.startsWith('//')) return text;
  try {
    const parsed = new URL(text);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {}
  return fallback;
}

export function renderTicketHtml(ticket) {
  const safeTicket = ticket && typeof ticket === 'object' ? ticket : {};
  const passengerList = Array.isArray(safeTicket.passengers) ? safeTicket.passengers : [];
  const passengerRows = passengerList.map((passenger) =>
    `<div class="passenger"><div><small>Name:</small><strong>${escapeHtml(passenger?.name)}</strong></div><div><small>Booked Seat:</small><strong>Seat ${escapeHtml(passenger?.seatNumber)}</strong></div></div>`
  ).join('');
  const safeLogoDataUrl = sanitizeImageDataUrl(safeTicket.logoDataUrl);
  const logo = safeLogoDataUrl
    ? `<img src="${escapeHtml(safeLogoDataUrl)}" alt="${escapeHtml(safeTicket.companyName || 'MK JOURNEYS')} logo">`
    : `MK<span class="logo-plane" aria-hidden="true">✈</span>`;
  const logoClass = safeLogoDataUrl ? ' logo-image' : '';

  const safeQrDataUrl = sanitizeImageDataUrl(safeTicket.qrDataUrl);
  const safeVerificationUrl = sanitizeTicketLinkUrl(safeTicket.verificationUrl);
  const safeDownloadUrl = sanitizeTicketLinkUrl(safeTicket.downloadUrl);

  const extraPassengers = Math.max(0, passengerList.length - 1);
  const pageHeight = Number(getTicketPageHeightMm(passengerList.length)) || TICKET_BASE_HEIGHT_MM;
  const extraScreenHeight = Math.max(0, Math.trunc(extraPassengers * TICKET_PASSENGER_ROW_PX));

  return `<!doctype html>
<html lang="en" style="--pdf-width:${TICKET_PAGE_WIDTH_MM}mm;--pdf-height:${pageHeight}mm;--extra-height:${extraScreenHeight}px">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <title>MK JOURNEYS ticket ${escapeHtml(safeTicket.reference)}</title>
  <style>
    @page { size: ${TICKET_PAGE_WIDTH_MM}mm ${pageHeight}mm; margin: 0; }
    * { box-sizing: border-box; }
    html { background: #101319; }
    body { margin: 0; min-height: 100vh; padding: 24px 12px; color: #f7f2eb; background: #101319; font-family: Arial, Helvetica, sans-serif; }
    .preview { width: 100%; display: grid; justify-items: center; gap: 16px; }

    /* ---------- Screen layout (grows with content, never squeezes) ---------- */
    .ticket {
      position: relative; isolation: isolate; display: flex; flex-direction: column;
      width: min(440px, 100%); min-height: calc(660px + var(--extra-height));
      overflow: hidden; padding: 22px 18px 17px; line-height: 1.15;
      border: 2px solid #ff8c19; border-radius: 27px; color: #f7f2eb;
      background-color: #e72722;
      background-image: radial-gradient(circle at 0 50%, #101319 0 13px, transparent 14px), radial-gradient(circle at 100% 50%, #101319 0 13px, transparent 14px), radial-gradient(circle at 20px 0, #101319 0 8px, transparent 9px), radial-gradient(circle at 60px 0, #101319 0 8px, transparent 9px), radial-gradient(circle at 100px 0, #101319 0 8px, transparent 9px), radial-gradient(circle at 140px 0, #101319 0 8px, transparent 9px), radial-gradient(circle at 180px 0, #101319 0 8px, transparent 9px), radial-gradient(circle at 220px 0, #101319 0 8px, transparent 9px), radial-gradient(circle at 260px 0, #101319 0 8px, transparent 9px), radial-gradient(circle at 300px 0, #101319 0 8px, transparent 9px), radial-gradient(circle at 340px 0, #101319 0 8px, transparent 9px), radial-gradient(circle at 380px 0, #101319 0 8px, transparent 9px), radial-gradient(circle at 20px 100%, #101319 0 8px, transparent 9px), radial-gradient(circle at 60px 100%, #101319 0 8px, transparent 9px), radial-gradient(circle at 100px 100%, #101319 0 8px, transparent 9px), radial-gradient(circle at 140px 100%, #101319 0 8px, transparent 9px), radial-gradient(circle at 180px 100%, #101319 0 8px, transparent 9px), radial-gradient(circle at 220px 100%, #101319 0 8px, transparent 9px), radial-gradient(circle at 260px 100%, #101319 0 8px, transparent 9px), radial-gradient(circle at 300px 100%, #101319 0 8px, transparent 9px), radial-gradient(circle at 340px 100%, #101319 0 8px, transparent 9px), radial-gradient(circle at 380px 100%, #101319 0 8px, transparent 9px), linear-gradient(155deg, #ff9a08 0%, #fb7309 34%, #ed3614 62%, #d91c24 100%);
    }
    .ticket::before { position: absolute; z-index: -1; content: ""; pointer-events: none; inset: 0; opacity: .21; background: radial-gradient(circle at 92% 10%, #fff 1px, transparent 2px) 0 0 / 11px 11px, radial-gradient(circle at 12% 27%, #fff 1px, transparent 2px) 0 0 / 11px 11px; mask-image: linear-gradient(90deg, #000 0 12%, transparent 25% 78%, #000 90%); -webkit-mask-image: linear-gradient(90deg, #000 0 12%, transparent 25% 78%, #000 90%); }

    .ticket-head { flex: 0 0 auto; display: flex; flex-direction: column; align-items: center; justify-content: center; padding-bottom: 18px; margin-bottom: 14px; text-align: center; color: #121316; border-bottom: 1px dashed rgba(255,255,255,.35); }
    .logo { height: 42px; margin-bottom: 4px; color: white; font-size: 41px; font-weight: 800; line-height: 1; letter-spacing: -7px; transform: skew(-9deg); white-space: nowrap; }
    .logo.logo-image { transform: none; }
    .logo img { display: block; max-width: 180px; height: 42px; object-fit: contain; }
    .logo-plane { display: inline-block; margin-left: 4px; color: white; font-size: 17px; vertical-align: top; transform: translateY(-4px) rotate(-17deg); }
    .brand { font-size: clamp(18px, 5vw, 25px); font-weight: 800; letter-spacing: .035em; line-height: 1.15; white-space: nowrap; }
    .subtitle { margin-top: 5px; font-size: clamp(12px, 3.2vw, 16px); letter-spacing: .04em; white-space: nowrap; }
    h1 { margin: 14px 0 0; color: #fffaf1; font-family: Georgia, 'Times New Roman', serif; font-size: clamp(26px, 7vw, 39px); font-weight: 700; line-height: 1; white-space: nowrap; }

    .ticket-content { display: flex; flex: 1 1 auto; min-height: 0; flex-direction: column; gap: 10px; }
    .booking-id { flex: 0 0 auto; padding: 11px 10px; border: 2px solid #ff8350; border-radius: 13px; outline: 1px solid rgba(255,174,121,.4); outline-offset: -6px; background: rgba(15,13,14,.91); text-align: center; font-size: clamp(11px, 3.4vw, 16px); white-space: nowrap; }
    .booking-id strong { color: #ffc098; }
    .passengers { flex: 0 0 auto; overflow: hidden; border: 1px solid rgba(255,187,154,.25); border-radius: 13px; background: rgba(16,12,14,.84); }
    .passenger { display: grid; grid-template-columns: 1fr 1fr; min-height: 57px; }
    .passenger + .passenger { border-top: 1px solid rgba(255,255,255,.16); }
    .passenger > div { min-width: 0; padding: 8px 11px; }
    .passenger > div + div { border-left: 1px solid rgba(255,255,255,.2); }
    .passenger small, .passenger strong { display: block; overflow-wrap: anywhere; }
    .passenger small { margin-bottom: 4px; color: #e4d7d0; font-size: 12px; }
    .passenger strong { color: #fff; font-size: clamp(13px, 3.7vw, 17px); line-height: 1.1; }

    .qr-panel { display: flex; flex: 1 1 auto; min-height: 0; flex-direction: column; align-items: center; justify-content: center; padding: 10px 8px 9px; border: 1px solid rgba(255,183,148,.22); border-radius: 14px; background: linear-gradient(150deg, rgba(102,13,15,.78), rgba(91,10,16,.91)); text-align: center; }
    .qr-header { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
    .qr-title { font-size: 15px; }
    .payment-status { flex: 0 0 auto; padding: 4px 8px; border: 1px solid rgba(255,211,172,.5); border-radius: 99px; color: #fff2df; background: rgba(52,12,12,.56); font-size: 10px; font-weight: 700; letter-spacing: .04em; white-space: nowrap; }
    .qr-frame { display: grid; flex: 0 0 auto; width: min(52%, 180px); aspect-ratio: 1; place-items: center; padding: 8px; border-radius: 14px; background: #fff; box-shadow: 0 0 0 2px rgba(255,230,200,.55); }
    .qr-frame img { display: block; width: 100%; height: 100%; image-rendering: pixelated; }
    .booked-time { margin-top: 10px; color: #f1ddd5; font-size: 11px; }
    .booked-date { margin-top: 2px; color: #fff; font-size: clamp(11px, 3.3vw, 15px); font-weight: 700; }
    .ticket-id { max-width: 100%; margin-top: 4px; color: #ead2ca; font-size: 9px; overflow-wrap: anywhere; }

    .ticket-footer { flex: 0 0 auto; margin-top: 11px; padding: 12px 0 1px; border-top: 2px dashed rgba(20,14,14,.76); text-align: center; font-size: clamp(12px, 3.6vw, 16px); }
    .ticket-support { display: block; margin-top: 5px; font-size: 10px; }
    .ticket-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 10px; }
    .ticket-actions a, .ticket-actions button { min-height: 42px; padding: 0 16px; border: 1px solid #f48c06; border-radius: 6px; color: #15110d; background: #f48c06; font: inherit; font-size: 14px; text-decoration: none; cursor: pointer; display: inline-flex; align-items: center; }
    @media (max-width: 380px) { body { padding-inline: 8px; } .ticket { padding: 19px 14px 14px; border-radius: 22px; } .ticket-content { gap: 8px; } .passenger > div { padding: 7px 8px; } }

    /* ---------- Print / PDF: fixed 80mm x var(--pdf-height), all sizes in mm ---------- */
    @media print {
      * { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
      html, body { width: var(--pdf-width); height: var(--pdf-height); min-height: 0; margin: 0; padding: 0; overflow: hidden; background: #101319; }
      .preview { display: block; width: var(--pdf-width); }
      .ticket { width: var(--pdf-width); height: calc(var(--pdf-height) - 0.3mm); min-height: 0; max-width: none; margin: 0; padding: 4.5mm 4.2mm 3.5mm; border-radius: 5mm; break-inside: avoid; page-break-after: avoid; }
      .ticket-head { padding-bottom: 2mm; margin-bottom: 0; }
      .logo { height: 9mm; margin-bottom: 1mm; font-size: 9mm; letter-spacing: -5.5px; }
      .logo img { height: 9mm; max-width: 48mm; }
      .logo-plane { font-size: 4mm; }
      .brand { font-size: 5.4mm; }
      .subtitle { margin-top: 1mm; font-size: 3.2mm; }
      h1 { margin-top: 2.5mm; font-size: 7.6mm; }
      .ticket-content { gap: 2.5mm; padding-top: 2.5mm; }
      .booking-id { padding: 2.4mm 2mm; font-size: 3.3mm; }
      .passenger { height: ${TICKET_PASSENGER_ROW_MM}mm; min-height: 0; }
      .passenger > div { padding: 2mm 2.5mm; overflow: hidden; }
      .passenger small { margin-bottom: 1mm; font-size: 2.8mm; }
      .passenger strong { font-size: 3.6mm; }
      .qr-panel { padding: 2mm; justify-content: space-evenly; }
      .qr-header { margin-bottom: 1.5mm; }
      .qr-title { font-size: 3.8mm; }
      .payment-status { padding: 0.8mm 2mm; font-size: 2.4mm; }
      .qr-frame { width: 30mm; height: 30mm; padding: 2mm; border-radius: 3mm; }
      .booked-time { margin-top: 2mm; font-size: 2.8mm; }
      .booked-date { margin-top: 1mm; font-size: 3.5mm; }
      .ticket-id { margin-top: 1mm; font-size: 2.3mm; }
      .ticket-footer { margin-top: 2mm; padding: 2.5mm 0 1mm; font-size: 3.4mm; }
      .ticket-support { margin-top: 1mm; font-size: 2.4mm; }
      .ticket-actions { display: none; }
    }
  </style>
</head>
<body>
  <div class="preview">
    <main class="ticket" aria-label="MK JOURNEYS booking ticket">
      <header class="ticket-head">
        <div class="logo${logoClass}" aria-label="${escapeHtml(safeTicket.companyName || 'MK JOURNEYS')} logo">${logo}</div>
        <div class="brand">${escapeHtml(safeTicket.companyName || 'MK JOURNEYS')}</div>
        <div class="subtitle">${escapeHtml(safeTicket.websiteName || 'STRANGERS TRIP')}</div>
        <h1>Booking Ticket</h1>
      </header>
      <section class="ticket-content">
        <div class="booking-id"><strong>BOOKING ID:</strong> ${escapeHtml(safeTicket.reference)}</div>
        <div class="passengers">${passengerRows}</div>
        <section class="qr-panel" aria-label="Ticket verification">
          <div class="qr-header">
            <div class="qr-title">QR</div>
            <span class="payment-status">${escapeHtml(safeTicket.paymentStatus)}</span>
          </div>
          <div class="qr-frame">${safeQrDataUrl ? `<img src="${escapeHtml(safeQrDataUrl)}" alt="Secure ticket verification QR code">` : ''}</div>
          <div class="booked-time">Booked Time and Date:</div>
          <div class="booked-date">${escapeHtml(formatTicketDateTime(safeTicket.bookedAt instanceof Date ? safeTicket.bookedAt : new Date(safeTicket.bookedAt || Date.now())))}</div>
          <div class="ticket-id">Ticket ID: ${escapeHtml(safeTicket.ticketId)}</div>
        </section>
      </section>
      <footer class="ticket-footer">${escapeHtml(safeTicket.ticketFooter || 'Scan the QR code to verify your ticket')}${safeTicket.supportContact ? `<small class="ticket-support">${escapeHtml(safeTicket.supportContact)}</small>` : ''}</footer>
    </main>
    <nav class="ticket-actions" aria-label="Ticket actions">
      <a href="${escapeHtml(safeVerificationUrl)}">Verify ticket</a>
      <a href="${escapeHtml(safeDownloadUrl)}" download>Download PDF</a>
    </nav>
  </div>
</body>
</html>`;
}
