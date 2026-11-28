import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import puppeteer from 'puppeteer';
import QRCode from 'qrcode';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { auth, firestore } from '../src/firebase.js';
import {
  clearTicketLogoCacheForTesting,
  escapeHtml,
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

describe('ticket preview XSS and sandbox hardening (Finding #1)', () => {
  it('escapeHtml safely handles null, undefined, non-string values, tags, quotes and event attributes', () => {
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(21)).toBe('21');
    expect(escapeHtml(true)).toBe('true');
    expect(escapeHtml('<script>alert("xss")</script>')).toBe('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(escapeHtml(`" onclick='alert(1)'`)).toBe('&quot; onclick=&#39;alert(1)&#39;');
  });

  it('escapes HTML tags, script injections, event-handler injections, and malformed seat numbers in renderTicketHtml', () => {
    const html = renderTicketHtml({
      reference: 'MK-XSS"</title><script>alert(1)</script>',
      ticketId: 'tok" onmouseover="alert(1)',
      companyName: 'MK <b onclick=alert(1)>CO</b>',
      websiteName: 'Trip</style><script>alert(2)</script>',
      passengers: [
        { name: '<script>alert(1)</script>', seatNumber: '1" onclick="alert(1)' },
        { name: '" onfocus="alert(2)" autofocus="', seatNumber: '<img src=x onerror=alert(3)>' },
        { name: null, seatNumber: undefined }
      ],
      bookedAt: new Date('2026-11-16T05:23:00.000Z'),
      paymentStatus: 'PAYMENT VERIFIED',
      qrDataUrl: 'javascript:alert(1)',
      logoDataUrl: 'javascript:alert(2)',
      verificationUrl: 'javascript:alert(3)',
      downloadUrl: '//evil.example/steal',
      ticketFooter: '<svg onload=alert(4)>',
      supportContact: '" onmouseenter="alert(5)'
    });

    // No executable scripts or unescaped inline event handler attributes on any HTML element
    const htmlWithStrippedAttrStrings = html.replace(/"[^"]*"/g, '""').replace(/'[^']*'/g, "''");
    expect(html).not.toMatch(/<script\b/i);
    expect(htmlWithStrippedAttrStrings).not.toMatch(/<[^>]+\son[a-z]+\s*=/i);
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('//evil.example');

    // Escaped dangerous strings remain inert text
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Seat 1&quot; onclick=&quot;alert(1)');
    expect(html).toContain('Seat &lt;img src=x onerror=alert(3)&gt;');
    expect(html).toContain('&lt;svg onload=alert(4)&gt;');
  });

  it('serves ticket preview with strict script-free Content-Security-Policy and X-Content-Type-Options', async () => {
    const verifySpy = vi.spyOn(auth, 'verifyIdToken').mockResolvedValue({
      uid: 'preview-customer-uid',
      email: 'preview@example.test',
      email_verified: true
    });
    const bookingSnapshot = {
      exists: true,
      id: 'MK-SEC-PREVIEW',
      data: () => ({
        reference: 'MK-SEC-PREVIEW',
        userId: 'preview-customer-uid',
        status: 'CONFIRMED',
        createdAt: new Date('2026-11-16T05:23:00.000Z'),
        passengers: [{ fullName: '<img src=x onerror=alert(1)>', seatNumber: 3 }],
        payment: { status: 'VERIFIED' },
        ticket: { id: 'safe-opaque-ticket-token', revokedAt: null }
      })
    };
    const collectionSpy = vi.spyOn(firestore, 'collection').mockImplementation((name) => {
      if (name === 'bookings') {
        return {
          doc: () => ({ get: async () => bookingSnapshot })
        };
      }
      return {
        doc: () => ({
          get: async () => ({ exists: false }),
          set: async () => {}
        })
      };
    });

    try {
      const res = await request(app)
        .get('/api/tickets/MK-SEC-PREVIEW/preview')
        .set('Authorization', 'Bearer mock-token');

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-security-policy']).toContain("script-src 'none'");
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(res.headers['content-security-policy']).toContain("frame-ancestors 'self'");
      expect(res.text).not.toMatch(/<script\b/i);
      expect(res.text).not.toMatch(/<[^>]+\son[a-z]+\s*=/i);
      expect(res.text).toContain('&lt;img src=x onerror=alert(1)&gt;');
    } finally {
      verifySpy.mockRestore();
      collectionSpy.mockRestore();
    }
  });

  it('configures TicketPreviewModal in src/App.jsx with restrictive sandbox="" and zero inline fitTicket script injection', () => {
    const source = readFileSync(new URL('../../src/App.jsx', import.meta.url), 'utf8');
    const modalSlice = source.slice(
      source.indexOf('function TicketPreviewModal'),
      source.indexOf('function ProfilePage')
    );

    expect(modalSlice).toContain('sandbox=""');
    expect(modalSlice).not.toContain('allow-scripts');
    expect(modalSlice).not.toContain('allow-same-origin');
    expect(modalSlice).not.toContain('<script>');
    expect(modalSlice).toContain('ResizeObserver');
  });
});
