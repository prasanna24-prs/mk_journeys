import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
export { DISPOSABLE_EMAIL_DOMAINS, extractEmailDomain, isDisposableEmail } from '../../shared/disposableEmail.js';

export function newOpaqueToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function encryptAadhaar(value, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `v1:${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${ciphertext.toString('base64url')}`;
}

export function bookingReference() {
  return `MK-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
}

export function csvCell(value) {
  let text = value === null || value === undefined ? '' : Array.isArray(value) ? value.join(', ') : String(value);
  if (/^[\t\r ]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export function safePublicUrl(path) {
  return new URL(path, process.env.PUBLIC_APP_URL || process.env.WEB_ORIGIN || 'http://localhost:5173').toString();
}

export function maskPassengerName(name) {
  const cleaned = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (!cleaned) return 'Passenger';
  return cleaned
    .split(' ')
    .map((part) => {
      if (part.length <= 1) return '*';
      if (part.length === 2) return `${part[0]}*`;
      const visible = part.length >= 5 ? part.slice(0, 2) : part.slice(0, 1);
      return `${visible}***`;
    })
    .join(' ');
}
