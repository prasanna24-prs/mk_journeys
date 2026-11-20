import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createTransport, sendMail } = vi.hoisted(() => ({
  createTransport: vi.fn(),
  sendMail: vi.fn()
}));

vi.mock('nodemailer', () => ({
  default: { createTransport }
}));

describe('SMTP email delivery', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('SMTP_HOST', 'smtp.example.test');
    vi.stubEnv('SMTP_PORT', '587');
    vi.stubEnv('SMTP_SECURE', 'false');
    vi.stubEnv('SMTP_USER', 'user-placeholder');
    vi.stubEnv('SMTP_PASSWORD', 'password-placeholder');
    vi.stubEnv('MAIL_FROM', 'MK JOURNEYS <no-reply@example.test>');
    vi.stubEnv('PUBLIC_APP_URL', 'https://journeys.example.test');
    sendMail.mockReset().mockResolvedValue({ messageId: 'mock-message-id' });
    createTransport.mockReset().mockReturnValue({ sendMail });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('sends a branded verification message with an expiring secure link', async () => {
    const { sendVerificationEmail } = await import('../src/mail.js');
    await sendVerificationEmail('traveller@example.test', 'opaque-verification-token');

    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: 'smtp.example.test',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: 'user-placeholder', pass: 'password-placeholder' }
    }));
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'traveller@example.test',
      subject: 'Verify your MK JOURNEYS account',
      text: expect.stringContaining('https://journeys.example.test/verify-email?token=opaque-verification-token'),
      html: expect.stringContaining('MK JOURNEYS')
    }));
    expect(sendMail.mock.calls[0][0].html).toContain('24 hours');
  });

  it('sends the password reset message using its shorter expiration', async () => {
    const { sendPasswordResetEmail } = await import('../src/mail.js');
    await sendPasswordResetEmail('traveller@example.test', 'opaque-reset-token');

    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
      subject: 'Reset your MK JOURNEYS password',
      text: expect.stringContaining('https://journeys.example.test/reset-password?token=opaque-reset-token')
    }));
    expect(sendMail.mock.calls[0][0].html).toContain('30 minutes');
  });

  it('reports provider failure without logging message contents or credentials', async () => {
    const { sendVerificationEmail } = await import('../src/mail.js');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    sendMail.mockRejectedValue(Object.assign(new Error('sensitive provider response'), { code: 'EAUTH' }));

    await expect(sendVerificationEmail('traveller@example.test', 'opaque-token')).rejects.toThrow('Email delivery failed');
    expect(log).toHaveBeenCalledWith('Email delivery failed.', { purpose: 'verification', code: 'EAUTH' });
    expect(log).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('sensitive provider response'));
  });
});
