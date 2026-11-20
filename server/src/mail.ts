import nodemailer, { SendMailOptions } from 'nodemailer';
import { config, hasMailConfiguration } from './config.js';

function transporter() {
  if (!hasMailConfiguration) throw new Error('Email delivery is not configured.');
  return nodemailer.createTransport({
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

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[character] || character);
}

function brandedTemplate(title: string, intro: string, buttonLabel: string, href: string, expiry: string): string {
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

async function deliver(options: SendMailOptions, purpose: string): Promise<void> {
  try {
    await transporter().sendMail(options);
  } catch (error) {
    const rawCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
    const code = rawCode && /^[A-Z0-9_]{1,32}$/.test(rawCode) ? rawCode : undefined;
    console.error('Email delivery failed.', { purpose, ...(code ? { code } : {}) });
    throw new Error('Email delivery failed. Please try again later.');
  }
}

export async function sendVerificationEmail(to: string, token: string): Promise<void> {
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

export async function sendPasswordResetEmail(to: string, token: string): Promise<void> {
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
