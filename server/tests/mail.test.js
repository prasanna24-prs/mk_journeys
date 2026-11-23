import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createTransport, sendMail, verify } = vi.hoisted(() => ({
  createTransport: vi.fn(),
  sendMail: vi.fn(),
  verify: vi.fn()
}));

vi.mock('nodemailer', () => ({
  default: { createTransport }
}));

describe('SMTP email delivery and configuration', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('SMTP_HOST', 'smtp.example.test');
    vi.stubEnv('SMTP_PORT', '587');
    vi.stubEnv('SMTP_SECURE', 'false');
    vi.stubEnv('SMTP_USER', 'user-placeholder');
    vi.stubEnv('SMTP_PASSWORD', 'password-placeholder');
    vi.stubEnv('MAIL_FROM', 'MK JOURNEYS <no-reply@example.test>');
    vi.stubEnv('ADMIN_EMAIL', 'mkjourneysofficial@gmail.com');
    vi.stubEnv('PUBLIC_APP_URL', 'https://journeys.example.test');
    sendMail.mockReset().mockResolvedValue({ messageId: 'mock-message-id' });
    verify.mockReset().mockResolvedValue(true);
    createTransport.mockReset().mockReturnValue({ sendMail, verify });

    const { clearSentEmailKeysForTesting } = await import('../src/mail.js');
    clearSentEmailKeysForTesting();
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

  it('reuses the cached transporter across multiple sends', async () => {
    const { sendVerificationEmail, sendPasswordResetEmail } = await import('../src/mail.js');
    await sendVerificationEmail('user1@example.test', 'token1');
    await sendPasswordResetEmail('user2@example.test', 'token2');

    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledTimes(2);
  });

  it('resets the cached transporter when requested', async () => {
    const { getTransporter, resetMailTransporter } = await import('../src/mail.js');
    getTransporter();
    expect(createTransport).toHaveBeenCalledTimes(1);

    resetMailTransporter();
    getTransporter();
    expect(createTransport).toHaveBeenCalledTimes(2);
  });

  it('configures bounded serverless timeouts on the Nodemailer transporter (5s connection, 5s greeting, 7s socket)', async () => {
    const { getTransporter, resetMailTransporter } = await import('../src/mail.js');
    resetMailTransporter();
    getTransporter();

    expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({
      connectionTimeout: 5_000,
      greetingTimeout: 5_000,
      socketTimeout: 7_000
    }));
  });

  it('successfully verifies the SMTP connection when transport.verify succeeds', async () => {
    const { verifySmtpConnection } = await import('../src/mail.js');
    const result = await verifySmtpConnection();

    expect(result).toEqual({ success: true });
    expect(verify).toHaveBeenCalled();
  });

  it('safely handles SMTP verification failure without leaking credentials in logs or responses', async () => {
    const { verifySmtpConnection } = await import('../src/mail.js');
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    verify.mockRejectedValue(Object.assign(new Error('535 5.7.8 Username and Password not accepted'), { code: 'EAUTH' }));

    const result = await verifySmtpConnection();

    expect(result).toEqual({ success: false, error: 'EAUTH' });
    expect(log).toHaveBeenCalledWith('SMTP connection verification failed.', { purpose: 'smtp-verify', code: 'EAUTH' });
    expect(log).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('Username and Password'));
  });

  it('returns failure when mail configuration is missing', async () => {
    vi.stubEnv('SMTP_HOST', '');
    vi.stubEnv('SMTP_PORT', '587');
    vi.stubEnv('SMTP_USER', '');
    vi.stubEnv('SMTP_PASSWORD', '');
    vi.stubEnv('MAIL_FROM', '');
    vi.resetModules();
    const { verifySmtpConnection } = await import('../src/mail.js');

    const result = await verifySmtpConnection();
    expect(result).toEqual({ success: false, error: 'Email delivery is not configured.' });
    expect(verify).not.toHaveBeenCalled();
  });

  describe('Customer booking acknowledgement (Task A)', () => {
    const sampleBooking = {
      reference: 'MK-BKG12345',
      customerName: 'Aarav Sharma',
      customerEmail: 'aarav@example.test',
      customerPhone: '+919876543210',
      seats: [4, 3],
      passengers: [
        { seatNumber: 3, name: 'Aarav Sharma' },
        { seatNumber: 4, name: 'Diya Sharma' }
      ],
      createdAt: new Date('2026-11-21T10:00:00Z')
    };

    it('sends customer booking acknowledgement with required subject and content', async () => {
      const { sendCustomerBookingEmail } = await import('../src/mail.js');
      const result = await sendCustomerBookingEmail(sampleBooking);

      expect(result).toEqual({ success: true, messageId: 'mock-message-id' });
      expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
        to: 'aarav@example.test',
        subject: 'MK JOURNEYS — Booking Request Received [Ref: MK-BKG12345]'
      }));

      const callArgs = sendMail.mock.calls[0][0];
      expect(callArgs.text).toContain('Aarav Sharma');
      expect(callArgs.text).toContain('MK-BKG12345');
      expect(callArgs.text).toContain('3, 4');
      expect(callArgs.text).toContain('Seat 3: Aarav Sharma');
      expect(callArgs.text).toContain('Seat 4: Diya Sharma');
      expect(callArgs.text).toContain('Passenger Count: 2');
      expect(callArgs.text).toContain('PENDING');
      expect(callArgs.text).toContain('mkjourneysofficial@gmail.com');
      expect(callArgs.text).toContain('NOT a confirmed ticket');
      expect(callArgs.text).not.toContain('CONFIRMED');
      expect(callArgs.html).toContain('Booking Request Received');
      expect(callArgs.html).toContain('MK-BKG12345');
      expect(callArgs.html).toContain('PENDING APPROVAL');
      expect(callArgs.html).toContain('Diya Sharma');
      expect(callArgs.html).not.toContain('aadhaar');
    });

    it('handles missing or invalid customer email safely without throwing', async () => {
      const { sendCustomerBookingEmail } = await import('../src/mail.js');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const resNoEmail = await sendCustomerBookingEmail({ ...sampleBooking, customerEmail: '' });
      expect(resNoEmail).toEqual({ success: false, reason: 'missing_email' });

      const resInvalidEmail = await sendCustomerBookingEmail({ ...sampleBooking, customerEmail: 'notanemail' });
      expect(resInvalidEmail).toEqual({ success: false, reason: 'missing_email' });

      expect(sendMail).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalled();
    });

    it('suppresses duplicate customer email sends for the same reference', async () => {
      const { sendCustomerBookingEmail } = await import('../src/mail.js');

      const firstResult = await sendCustomerBookingEmail(sampleBooking);
      expect(firstResult.success).toBe(true);
      expect(sendMail).toHaveBeenCalledTimes(1);

      const duplicateResult = await sendCustomerBookingEmail(sampleBooking);
      expect(duplicateResult).toEqual({ success: false, reason: 'duplicate_suppressed' });
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it('reports sanitized error on delivery failure without leaking credentials', async () => {
      const { sendCustomerBookingEmail } = await import('../src/mail.js');
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      sendMail.mockRejectedValue(Object.assign(new Error('SMTP connection timed out password=secret'), { code: 'ETIMEDOUT' }));

      const result = await sendCustomerBookingEmail(sampleBooking);
      expect(result).toEqual({ success: false, error: 'ETIMEDOUT' });
      expect(errorSpy).toHaveBeenCalledWith('Customer booking email delivery failed.', {
        purpose: 'customer-booking-acknowledgement',
        reference: 'MK-BKG12345',
        code: 'ETIMEDOUT'
      });
      expect(errorSpy).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('password=secret'));
    });
  });

  describe('Administrator new-booking notification (Task B)', () => {
    const sampleBooking = {
      reference: 'MK-ADM999',
      customerName: 'Priya Patel',
      customerEmail: 'priya@example.test',
      customerPhone: '+919876543219',
      seats: [12],
      passengers: [{ seatNumber: 12, name: 'Priya Patel' }],
      createdAt: new Date('2026-11-21T11:30:00Z')
    };

    it('sends administrator notification to configured ADMIN_EMAIL with dashboard link', async () => {
      const { sendAdminBookingEmail } = await import('../src/mail.js');
      const result = await sendAdminBookingEmail(sampleBooking);

      expect(result).toEqual({ success: true, messageId: 'mock-message-id' });
      expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
        to: 'mkjourneysofficial@gmail.com',
        subject: 'New Booking Request — MK-ADM999 | MK JOURNEYS'
      }));

      const callArgs = sendMail.mock.calls[0][0];
      expect(callArgs.text).toContain('MK-ADM999');
      expect(callArgs.text).toContain('Priya Patel');
      expect(callArgs.text).toContain('priya@example.test');
      expect(callArgs.text).toContain('+919876543219');
      expect(callArgs.text).toContain('Selected Seats: 12');
      expect(callArgs.text).toContain('Passenger Count: 1');
      expect(callArgs.text).toContain('PENDING');
      expect(callArgs.text).toContain('https://journeys.example.test/admin');
      expect(callArgs.text).toContain('ACTION REQUIRED');
      expect(callArgs.html).toContain('Open Admin Dashboard');
      expect(callArgs.html).toContain('https://journeys.example.test/admin');
    });

    it('suppresses duplicate admin email sends for the same reference', async () => {
      const { sendAdminBookingEmail } = await import('../src/mail.js');

      const first = await sendAdminBookingEmail(sampleBooking);
      expect(first.success).toBe(true);
      expect(sendMail).toHaveBeenCalledTimes(1);

      const second = await sendAdminBookingEmail(sampleBooking);
      expect(second).toEqual({ success: false, reason: 'duplicate_suppressed' });
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it('reports sanitized error on admin email failure without leaking credentials', async () => {
      const { sendAdminBookingEmail } = await import('../src/mail.js');
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      sendMail.mockRejectedValue(Object.assign(new Error('Auth failed secret-key'), { code: 'EAUTH' }));

      const result = await sendAdminBookingEmail(sampleBooking);
      expect(result).toEqual({ success: false, error: 'EAUTH' });
      expect(errorSpy).toHaveBeenCalledWith('Administrator booking email delivery failed.', {
        purpose: 'admin-booking-notification',
        reference: 'MK-ADM999',
        code: 'EAUTH'
      });
      expect(errorSpy).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('secret-key'));
    });

    it('includes individual passenger mobile numbers for all dynamic passengers in admin email', async () => {
      const { sendAdminBookingEmail } = await import('../src/mail.js');
      const multiPassengerBooking = {
        reference: 'MK-MULTI-333',
        customerName: 'Sanjay Kapoor',
        customerEmail: 'sanjay@example.test',
        customerPhone: '+919876543200',
        seats: [7, 8, 9],
        passengers: [
          { seatNumber: 7, name: 'Sanjay Kapoor', phone: '+919876543201' },
          { seatNumber: 8, name: 'Geeta Kapoor', phone: '+919876543202' },
          { seatNumber: 9, name: 'Rohan Kapoor', phone: '+919876543203' }
        ],
        createdAt: new Date('2026-11-21T12:00:00Z')
      };

      const result = await sendAdminBookingEmail(multiPassengerBooking);
      expect(result.success).toBe(true);
      expect(sendMail).toHaveBeenCalledTimes(1);

      const callArgs = sendMail.mock.calls[0][0];
      // Text format verification
      expect(callArgs.text).toContain('Passenger Details:');
      expect(callArgs.text).toContain('Passenger 1\n- Name: Sanjay Kapoor\n- Seat: 7\n- Mobile: +919876543201');
      expect(callArgs.text).toContain('Passenger 2\n- Name: Geeta Kapoor\n- Seat: 8\n- Mobile: +919876543202');
      expect(callArgs.text).toContain('Passenger 3\n- Name: Rohan Kapoor\n- Seat: 9\n- Mobile: +919876543203');

      // HTML table verification
      expect(callArgs.html).toContain('Passenger Details');
      expect(callArgs.html).toContain('Mobile');
      expect(callArgs.html).toContain('+919876543201');
      expect(callArgs.html).toContain('+919876543202');
      expect(callArgs.html).toContain('+919876543203');
    });

    it('displays fallback "Not provided" when passenger mobile number is missing', async () => {
      const { sendAdminBookingEmail } = await import('../src/mail.js');
      const missingPhoneBooking = {
        reference: 'MK-NO-PHONE-444',
        customerName: 'Anil Gupta',
        customerEmail: 'anil@example.test',
        customerPhone: '',
        seats: [10, 11],
        passengers: [
          { seatNumber: 10, name: 'Anil Gupta', phone: '+919876543211' },
          { seatNumber: 11, name: 'Sunita Gupta', phone: '' }
        ],
        createdAt: new Date('2026-11-21T12:00:00Z')
      };

      const result = await sendAdminBookingEmail(missingPhoneBooking);
      expect(result.success).toBe(true);

      const callArgs = sendMail.mock.calls[0][0];
      expect(callArgs.text).toContain('Passenger 1\n- Name: Anil Gupta\n- Seat: 10\n- Mobile: +919876543211');
      expect(callArgs.text).toContain('Passenger 2\n- Name: Sunita Gupta\n- Seat: 11\n- Mobile: Not provided');
      expect(callArgs.html).toContain('Not provided');
    });
  });

  describe('Independent dual notification dispatch (Task C & D)', () => {
    const booking = {
      reference: 'MK-INDEP-100',
      customerName: 'Rohan Kumar',
      customerEmail: 'rohan@example.test',
      customerPhone: '+919876543220',
      seats: [1],
      passengers: [{ seatNumber: 1, name: 'Rohan Kumar' }],
      createdAt: new Date()
    };

    it('dispatches both emails concurrently and independent failure of customer email does not prevent admin email', async () => {
      const { sendNewBookingEmails } = await import('../src/mail.js');
      sendMail
        .mockRejectedValueOnce(Object.assign(new Error('Customer reject'), { code: 'ENOTFOUND' }))
        .mockResolvedValueOnce({ messageId: 'admin-msg-id' });

      const outcome = await sendNewBookingEmails(booking);

      expect(sendMail).toHaveBeenCalledTimes(2);
      expect(outcome.customer).toEqual({ success: false, error: 'ENOTFOUND' });
      expect(outcome.admin).toEqual({ success: true, messageId: 'admin-msg-id' });
    });

    it('independent failure of admin email does not prevent customer email', async () => {
      const { sendNewBookingEmails } = await import('../src/mail.js');
      sendMail
        .mockResolvedValueOnce({ messageId: 'cust-msg-id' })
        .mockRejectedValueOnce(Object.assign(new Error('Admin reject'), { code: 'ECONNREFUSED' }));

      const outcome = await sendNewBookingEmails(booking);

      expect(sendMail).toHaveBeenCalledTimes(2);
      expect(outcome.customer).toEqual({ success: true, messageId: 'cust-msg-id' });
      expect(outcome.admin).toEqual({ success: false, error: 'ECONNREFUSED' });
    });

    it('starts both sends concurrently, does not finish aggregator until both settle, isolates failures, and logs errors', async () => {
      const { sendNewBookingEmails } = await import('../src/mail.js');

      let resolveCust, rejectAdmin;
      const custPromise = new Promise((resolve) => { resolveCust = resolve; });
      const adminPromise = new Promise((_, reject) => { rejectAdmin = reject; });

      sendMail
        .mockImplementationOnce(() => custPromise)
        .mockImplementationOnce(() => adminPromise);

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      let aggregatorSettled = false;
      const aggregatorPromise = sendNewBookingEmails(booking).then((res) => {
        aggregatorSettled = true;
        return res;
      });

      // 1. Verify both customer and admin sends are immediately started
      expect(sendMail).toHaveBeenCalledTimes(2);

      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }

      // 2. Verify aggregator does NOT finish while either send remains pending
      expect(aggregatorSettled).toBe(false);

      // Settle customer send (success)
      resolveCust({ messageId: 'cust-msg-resolved' });
      for (let i = 0; i < 5; i++) {
        await Promise.resolve();
      }
      // Still not finished because admin send is pending
      expect(aggregatorSettled).toBe(false);

      // Settle admin send (failure)
      rejectAdmin(Object.assign(new Error('Admin SMTP down'), { code: 'ETIMEDOUT' }));

      // 3. Verify aggregator settles once both are complete
      const outcome = await aggregatorPromise;
      expect(aggregatorSettled).toBe(true);

      // 4. Verify failure isolation: customer succeeded, admin failed
      expect(outcome.customer).toEqual({ success: true, messageId: 'cust-msg-resolved' });
      expect(outcome.admin).toEqual({ success: false, error: 'ETIMEDOUT' });

      // 5. Confirm failure was observable and logged to console.error
      expect(errorSpy).toHaveBeenCalledWith(
        'Administrator booking email delivery failed.',
        expect.objectContaining({ reference: booking.reference, code: 'ETIMEDOUT' })
      );
    });
  });

  describe('Customer booking confirmation & status transitions (Stage 4)', () => {
    const confirmedBooking = {
      reference: 'MK-CONF-777',
      customerName: 'Meera Nair',
      customerEmail: 'meera@example.test',
      seats: [7],
      passengers: [{ seatNumber: 7, name: 'Meera Nair' }],
      payment: { status: 'VERIFIED' },
      ticket: { id: 'ticket-token-777' }
    };

    it('sends customer booking confirmed email with ticket links and verified status', async () => {
      const { sendCustomerBookingConfirmedEmail } = await import('../src/mail.js');
      const result = await sendCustomerBookingConfirmedEmail(confirmedBooking);

      expect(result).toEqual({ success: true, messageId: 'mock-message-id' });
      expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
        to: 'meera@example.test',
        subject: 'MK JOURNEYS — Booking Confirmed & Ticket Issued [Ref: MK-CONF-777]'
      }));

      const callArgs = sendMail.mock.calls[0][0];
      expect(callArgs.text).toContain('MK-CONF-777');
      expect(callArgs.text).toContain('Meera Nair');
      expect(callArgs.text).toContain('CONFIRMED');
      expect(callArgs.text).toContain('VERIFIED');
      expect(callArgs.text).toContain('Seat 7: Meera Nair');
      expect(callArgs.text).toContain('/booking/MK-CONF-777');
      expect(callArgs.text).toContain('/api/tickets/MK-CONF-777/download');
      expect(callArgs.text).toContain('/api/tickets/MK-CONF-777/preview');
      expect(callArgs.html).toContain('Booking Confirmed!');
      expect(callArgs.html).toContain('CONFIRMED &amp; ISSUED');
    });

    it('suppresses duplicate confirmation emails using deterministic key', async () => {
      const { sendCustomerBookingConfirmedEmail } = await import('../src/mail.js');
      const first = await sendCustomerBookingConfirmedEmail(confirmedBooking);
      expect(first.success).toBe(true);

      const duplicate = await sendCustomerBookingConfirmedEmail(confirmedBooking);
      expect(duplicate).toEqual({ success: false, reason: 'duplicate_suppressed' });
      expect(sendMail).toHaveBeenCalledTimes(1);
    });

    it('sends customer booking cancelled email with accurate refund statement', async () => {
      const { sendCustomerBookingCancelledEmail } = await import('../src/mail.js');
      const cancelledBooking = {
        reference: 'MK-CANC-888',
        customerName: 'Kunal Verma',
        customerEmail: 'kunal@example.test',
        seats: [8],
        payment: { status: 'REFUNDED' }
      };

      const result = await sendCustomerBookingCancelledEmail(cancelledBooking);
      expect(result).toEqual({ success: true, messageId: 'mock-message-id' });
      expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
        to: 'kunal@example.test',
        subject: 'MK JOURNEYS — Booking Cancelled [Ref: MK-CANC-888]'
      }));

      const callArgs = sendMail.mock.calls[0][0];
      expect(callArgs.text).toContain('MK-CANC-888');
      expect(callArgs.text).toContain('CANCELLED');
      expect(callArgs.text).toContain('successfully refunded');
      expect(callArgs.html).toContain('CANCELLED');
    });

    it('sends customer booking rejected email with released seats notice', async () => {
      const { sendCustomerBookingRejectedEmail } = await import('../src/mail.js');
      const rejectedBooking = {
        reference: 'MK-REJ-999',
        customerName: 'Neha Sen',
        customerEmail: 'neha@example.test',
        seats: [9]
      };

      const result = await sendCustomerBookingRejectedEmail(rejectedBooking);
      expect(result).toEqual({ success: true, messageId: 'mock-message-id' });
      expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({
        to: 'neha@example.test',
        subject: 'MK JOURNEYS — Booking Request Update [Ref: MK-REJ-999]'
      }));

      const callArgs = sendMail.mock.calls[0][0];
      expect(callArgs.text).toContain('MK-REJ-999');
      expect(callArgs.text).toContain('REJECTED');
      expect(callArgs.text).toContain('released back to general availability');
      expect(callArgs.html).toContain('REQUEST NOT APPROVED');
    });
  });
});
