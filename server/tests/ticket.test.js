import puppeteer from 'puppeteer';
import QRCode from 'qrcode';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearTicketLogoCacheForTesting,
  formatTicketDateTime,
  getDefaultTicketLogoDataUrl,
  renderTicketHtml,
  resolveTicketLogoPath
} from '../src/ticket.js';

describe('ticket logo resolution and packaging', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    clearTicketLogoCacheForTesting();
  });

  it('resolves the real logo in local development', () => {
    delete process.env.TICKET_LOGO_PATH;
    delete process.env.LAMBDA_TASK_ROOT;

    const logoPath = resolveTicketLogoPath();
    expect(logoPath).toMatch(/public[\\/]images[\\/]mk-journeys-logo\.png$/);
  });

  it('resolves the packaged logo in Netlify serverless environment via LAMBDA_TASK_ROOT', () => {
    // Point LAMBDA_TASK_ROOT to the repository root where public/images/mk-journeys-logo.png exists
    const repoRoot = resolveTicketLogoPath().replace(/[\\/]public[\\/]images[\\/]mk-journeys-logo\.png$/, '');
    process.env.LAMBDA_TASK_ROOT = repoRoot;
    delete process.env.TICKET_LOGO_PATH;

    const logoPath = resolveTicketLogoPath();
    expect(logoPath).toBeDefined();
    expect(logoPath).toContain('public');
    expect(logoPath).toMatch(/mk-journeys-logo\.png$/);
  });

  it('generates a valid data:image/png;base64 URL with PNG magic signature', async () => {
    clearTicketLogoCacheForTesting();
    const dataUrl = await getDefaultTicketLogoDataUrl();
    expect(dataUrl.startsWith('data:image/png;base64,')).toBe(true);

    const base64Data = dataUrl.replace('data:image/png;base64,', '');
    const buffer = Buffer.from(base64Data, 'base64');
    // PNG signature: 0x89, 'P', 'N', 'G'
    expect(buffer.subarray(0, 4).toString('hex')).toBe('89504e47');
    expect(buffer.byteLength).toBeGreaterThan(100_000);
  });

  it('provides a clear, safe diagnostic error when the logo asset is missing', async () => {
    clearTicketLogoCacheForTesting();
    // Simulate non-existent logo via TICKET_LOGO_PATH for test isolation
    process.env.TICKET_LOGO_PATH = 'C:\\nonexistent\\path\\to\\logo.png';

    expect(() => {
      resolveTicketLogoPath();
    }).toThrow(/The default MK JOURNEYS ticket logo asset could not be found/);

    await expect(getDefaultTicketLogoDataUrl()).rejects.toThrow(
      /The default MK JOURNEYS ticket logo asset could not be found/
    );
  });
});

describe('dynamic ticket rendering', () => {
  it('formats booking timestamps in the configured timezone', () => {
    expect(formatTicketDateTime(new Date('2026-11-16T05:23:00.000Z'))).toMatch(/16 Nov 2026, 10:53 (am|AM) IST/);
  });

  it('renders every passenger and seat while escaping dynamic text', () => {
    const html = renderTicketHtml({
      reference: 'MK-ABC123',
      ticketId: 'ticket-identifier',
      passengers: [
        { name: '<img src=x onerror=alert(1)>', seatNumber: 1 },
        { name: 'Taylor Example', seatNumber: 21 }
      ],
      bookedAt: new Date('2026-11-16T05:23:00.000Z'),
      paymentStatus: 'PAYMENT VERIFIED',
      qrDataUrl: 'data:image/png;base64,cXItZGF0YQ==',
      verificationUrl: 'https://journeys.example.test/tickets/verify/opaque-token',
      downloadUrl: '/api/tickets/MK-ABC123/download'
    });

    expect(html).toContain('BOOKING ID:</strong> MK-ABC123');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(html).toContain('Taylor Example');
    expect(html).toContain('Seat 1');
    expect(html).toContain('Seat 21');
    expect(html).toContain('Ticket ID: ticket-identifier');
    expect(html).toContain('PAYMENT VERIFIED');
    expect(html).toContain('data:image/png;base64,cXItZGF0YQ==');
    expect(html).toContain('https://journeys.example.test/tickets/verify/opaque-token');
    expect(html).toContain('Scan the QR code to verify your ticket');
  });

  it('renders configured branding, logo, support details and footer as escaped content', () => {
    const html = renderTicketHtml({
      reference: 'MK-ABC123',
      ticketId: 'ticket-identifier',
      companyName: 'MK <JOURNEYS>',
      websiteName: 'Journey & Co.',
      logoDataUrl: 'data:image/png;base64,bG9nbw==',
      passengers: [{ name: 'Taylor Example', seatNumber: 1 }],
      bookedAt: new Date('2026-11-16T05:23:00.000Z'),
      paymentStatus: 'PAYMENT VERIFIED',
      ticketFooter: 'Scan & verify <securely>',
      supportContact: 'support@example.test',
      qrDataUrl: 'data:image/png;base64,cXItZGF0YQ==',
      verificationUrl: 'https://journeys.example.test/tickets/verify/opaque-token',
      downloadUrl: '/api/tickets/MK-ABC123/download'
    });

    expect(html).toContain('MK &lt;JOURNEYS&gt;');
    expect(html).toContain('Journey &amp; Co.');
    expect(html).toContain('src="data:image/png;base64,bG9nbw=="');
    expect(html).toContain('Scan &amp; verify &lt;securely&gt;');
    expect(html).toContain('support@example.test');
  });

  it('embeds the real MK JOURNEYS logo and renders it without distortion in the PDF', async () => {
    const logoDataUrl = await getDefaultTicketLogoDataUrl();
    const qrDataUrl = await QRCode.toDataURL('https://journeys.example.test/tickets/verify/test-token');
    const html = renderTicketHtml({
      reference: 'MK-ABC123',
      ticketId: 'ticket-identifier',
      logoDataUrl,
      passengers: [{ name: 'Taylor Example', seatNumber: 1 }],
      bookedAt: new Date('2026-11-16T05:23:00.000Z'),
      paymentStatus: 'PAYMENT VERIFIED',
      qrDataUrl,
      verificationUrl: 'https://journeys.example.test/tickets/verify/test-token',
      downloadUrl: '/api/tickets/MK-ABC123/download'
    });
    const browser = await puppeteer.launch({ headless: true });

    try {
      const page = await browser.newPage();
      await page.setContent(html, { waitUntil: 'load' });
      await page.waitForFunction(
        () => Array.from(document.images).every((image) => image.complete && image.naturalWidth > 0),
        { timeout: 10_000 }
      );
      const logo = await page.evaluate(() => {
        const image = document.querySelector('.logo img');
        if (!image) return null;
        const bounds = image.getBoundingClientRect();
        return { width: bounds.width, height: bounds.height, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight };
      });
      expect(logo).not.toBeNull();
      expect(logo?.naturalWidth).toBeGreaterThan(0);
      expect(logo?.naturalHeight).toBeGreaterThan(0);
      expect(Math.abs((logo?.width || 0) / (logo?.height || 1) - 1)).toBeLessThan(0.1);

      await page.emulateMediaType('print');
      const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
      expect(Buffer.from(pdf.subarray(0, 5)).toString()).toBe('%PDF-');
      expect(pdf.byteLength).toBeGreaterThan(5_000);
    } finally {
      await browser.close();
    }
  }, 20_000);
});
