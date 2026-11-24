import { randomUUID } from 'node:crypto';
import zlib from 'node:zlib';
import puppeteerCore from 'puppeteer-core';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handler as netlifyApiHandler } from '../../netlify/functions/api.js';
import { app } from '../src/app.js';
import { auth, firestore, isEmulatorActive } from '../src/firebase.js';
import {
  generateTicketPdf,
  getChromium,
  getChromiumPackUrl,
  isServerlessEnvironment,
  launchPdfBrowser,
  OFFICIAL_CHROMIUM_PACK_URL,
  resetChromiumCacheForTesting
} from '../src/pdf.js';

describe('PDF Browser Adapter & Ticket Download Integration', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('Adapter Selection & Environment Detection', () => {
    it('detects local environment by default or when PDF_RUNTIME=local', () => {
      delete process.env.NETLIFY;
      delete process.env.AWS_LAMBDA_FUNCTION_NAME;
      delete process.env.LAMBDA_TASK_ROOT;
      delete process.env.PDF_RUNTIME;

      expect(isServerlessEnvironment()).toBe(false);

      process.env.PDF_RUNTIME = 'local';
      expect(isServerlessEnvironment()).toBe(false);
    });

    it('detects serverless environment when NETLIFY=true, Lambda env vars are set, or PDF_RUNTIME=serverless', () => {
      process.env.NETLIFY = 'true';
      expect(isServerlessEnvironment()).toBe(true);
      delete process.env.NETLIFY;

      process.env.AWS_LAMBDA_FUNCTION_NAME = 'netlify-api-function';
      expect(isServerlessEnvironment()).toBe(true);
      delete process.env.AWS_LAMBDA_FUNCTION_NAME;

      process.env.LAMBDA_TASK_ROOT = '/var/task';
      expect(isServerlessEnvironment()).toBe(true);
      delete process.env.LAMBDA_TASK_ROOT;

      process.env.PDF_RUNTIME = 'serverless';
      expect(isServerlessEnvironment()).toBe(true);
    });

    it('uses the official Chromium pack URL by default and validates custom HTTPS URLs', () => {
      delete process.env.CHROMIUM_PACK_URL;
      expect(getChromiumPackUrl()).toBe(OFFICIAL_CHROMIUM_PACK_URL);

      process.env.CHROMIUM_PACK_URL = 'https://storage.googleapis.com/custom-bucket/chromium-pack.tar';
      expect(getChromiumPackUrl()).toBe('https://storage.googleapis.com/custom-bucket/chromium-pack.tar');

      process.env.CHROMIUM_PACK_URL = 'http://insecure-cdn.example.test/pack.tar';
      expect(() => getChromiumPackUrl()).toThrow(/HTTPS/i);

      process.env.CHROMIUM_PACK_URL = 'not-a-valid-url';
      expect(() => getChromiumPackUrl()).toThrow(/Invalid CHROMIUM_PACK_URL/i);
    });

    it('launches via custom or local adapter in local environment', async () => {
      const mockBrowser = {
        close: vi.fn().mockResolvedValue(undefined),
        newPage: vi.fn()
      };
      const customLauncher = vi.fn().mockResolvedValue(mockBrowser);

      const browser = await launchPdfBrowser({ customLauncher });
      expect(customLauncher).toHaveBeenCalledOnce();
      expect(browser).toBe(mockBrowser);
    });

    it('lazily loads and caches the Chromium module using dynamic import', async () => {
      resetChromiumCacheForTesting();
      const chromium = await getChromium();
      expect(chromium).toBeDefined();
      expect(typeof chromium.executablePath).toBe('function');
      expect(Array.isArray(chromium.args)).toBe(true);

      const cached = await getChromium();
      expect(cached).toBe(chromium);
    });

    it('uses lazy Chromium and puppeteer-core when running in serverless mode', async () => {
      const chromium = await getChromium();
      const execSpy = vi.spyOn(chromium, 'executablePath').mockResolvedValue('/mock/path/chromium');
      const mockBrowser = { close: vi.fn(), newPage: vi.fn() };
      const launchSpy = vi.spyOn(puppeteerCore, 'launch').mockResolvedValue(mockBrowser);

      try {
        const browser = await launchPdfBrowser({ forceServerless: true });
        expect(execSpy).toHaveBeenCalledWith(OFFICIAL_CHROMIUM_PACK_URL);
        expect(launchSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            executablePath: '/mock/path/chromium',
            args: chromium.args
          })
        );
        expect(browser).toBe(mockBrowser);
      } finally {
        execSpy.mockRestore();
        launchSpy.mockRestore();
      }
    });
  });

  describe('Error Handling & Lifecycle Cleanup', () => {
    it('propagates browser launch failures without masking errors', async () => {
      const launchError = new Error('Browser binary launch failed');
      const customLauncher = vi.fn().mockRejectedValue(launchError);

      await expect(generateTicketPdf('<html>Test</html>', { customLauncher })).rejects.toThrow(
        'Browser binary launch failed'
      );
    });

    it('guarantees browser cleanup occurs when page operations or PDF generation fail', async () => {
      const closeSpy = vi.fn().mockResolvedValue(undefined);
      const mockPage = {
        setContent: vi.fn().mockResolvedValue(undefined),
        waitForFunction: vi.fn().mockRejectedValue(new Error('Image render timeout')),
        emulateMediaType: vi.fn(),
        pdf: vi.fn()
      };
      const mockBrowser = {
        newPage: vi.fn().mockResolvedValue(mockPage),
        close: closeSpy
      };
      const customLauncher = vi.fn().mockResolvedValue(mockBrowser);

      await expect(generateTicketPdf('<html>Test</html>', { customLauncher })).rejects.toThrow(
        'Image render timeout'
      );

      expect(closeSpy).toHaveBeenCalledOnce();
    });

    it('cleans up browser even when page.pdf generation fails', async () => {
      const closeSpy = vi.fn().mockResolvedValue(undefined);
      const mockPage = {
        setContent: vi.fn().mockResolvedValue(undefined),
        waitForFunction: vi.fn().mockResolvedValue(true),
        emulateMediaType: vi.fn().mockResolvedValue(undefined),
        pdf: vi.fn().mockRejectedValue(new Error('Out of memory during PDF printing'))
      };
      const mockBrowser = {
        newPage: vi.fn().mockResolvedValue(mockPage),
        close: closeSpy
      };
      const customLauncher = vi.fn().mockResolvedValue(mockBrowser);

      await expect(generateTicketPdf('<html>Test</html>', { customLauncher })).rejects.toThrow(
        'Out of memory during PDF printing'
      );

      expect(closeSpy).toHaveBeenCalledOnce();
    });
  });

  describe('End-to-End Ticket Download Endpoint', () => {
    const customerUid = `pdf-customer-${randomUUID()}`;
    const otherCustomerUid = `pdf-other-${randomUUID()}`;
    const sessionToken = `customer-session-${randomUUID()}`;
    const otherSessionToken = `other-session-${randomUUID()}`;
    const testReference = `MK-PDF-${randomUUID().slice(0, 6).toUpperCase()}`;
    const testTicketId = `ticket-${randomUUID()}`;
    const CANONICAL_TRIP_ID = 'canonical-trip';

    let originalVerifyIdToken = null;

    beforeAll(async () => {
      if (!firestore) return;

      originalVerifyIdToken = auth.verifyIdToken;
      auth.verifyIdToken = async (token) => {
        if (token === otherSessionToken || (typeof token === 'string' && token.includes('other'))) {
          return {
            uid: otherCustomerUid,
            email: 'other-pdf@example.test',
            name: 'Other Customer',
            email_verified: true
          };
        }
        return {
          uid: customerUid,
          email: 'pdf-customer@example.test',
          name: 'PDF Test Customer',
          email_verified: true
        };
      };

      // Seed settings
      await firestore.doc('settings/admin').set({
        companyName: 'MK JOURNEYS',
        websiteName: 'STRANGERS TRIP',
        ticketFooter: 'Scan to verify ticket'
      }, { merge: true });

      // Seed customer profiles
      await firestore.collection('customers').doc(customerUid).set({
        uid: customerUid,
        email: 'pdf-customer@example.test',
        name: 'PDF Test Customer',
        phone: '+919876543290',
        createdAt: new Date(),
        updatedAt: new Date()
      });

      // Seed confirmed & verified booking with ticket
      const now = new Date();
      await firestore.collection('bookings').doc(testReference).set({
        reference: testReference,
        tripId: CANONICAL_TRIP_ID,
        userId: customerUid,
        customerId: customerUid,
        customerName: 'PDF Test Customer',
        customerEmail: 'pdf-customer@example.test',
        customerPhone: '+919876543290',
        seats: [1],
        passengerCount: 1,
        status: 'CONFIRMED',
        payment: {
          status: 'VERIFIED',
          verifiedAt: now
        },
        ticket: {
          id: testTicketId,
          issuedAt: now,
          revokedAt: null
        },
        passengers: [
          {
            seatNumber: 1,
            fullName: 'PDF Passenger 1',
            email: 'passenger-1@example.test',
            phone: '+919876543291'
          }
        ],
        createdAt: now,
        updatedAt: now
      });
    });

    afterAll(async () => {
      if (auth && originalVerifyIdToken) {
        auth.verifyIdToken = originalVerifyIdToken;
      }
      if (isEmulatorActive && firestore) {
        await firestore.collection('customers').doc(customerUid).delete().catch(() => {});
        await firestore.collection('bookings').doc(testReference).delete().catch(() => {});
      }
    });

    it('requires authentication to download ticket PDF', async () => {
      const response = await request(app).get(`/api/tickets/${encodeURIComponent(testReference)}/download`);
      expect(response.status).toBe(401);
    });

    it('rejects download attempts by a different customer (returns 404)', async () => {
      const response = await request(app)
        .get(`/api/tickets/${encodeURIComponent(testReference)}/download`)
        .set('Authorization', `Bearer ${otherSessionToken}`);
      expect(response.status).toBe(404);
    });

    it('successfully generates and streams the PDF for authorized customer with verified ticket', async () => {
      const response = await request(app)
        .get(`/api/tickets/${encodeURIComponent(testReference)}/download`)
        .set('Authorization', `Bearer ${sessionToken}`);

      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toBe('application/pdf');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['content-disposition']).toBe(
        `attachment; filename="mk-ticket-${testReference}.pdf"`
      );

      // Verify valid PDF file signature
      const bodyBuffer = Buffer.from(response.body);
      expect(bodyBuffer.subarray(0, 5).toString()).toBe('%PDF-');
      expect(bodyBuffer.byteLength).toBeGreaterThan(5_000);
    });

    it('generates and streams uncorrupted Base64 binary PDF through Netlify serverless handler', async () => {
      const event = {
        httpMethod: 'GET',
        path: `/api/tickets/${encodeURIComponent(testReference)}/download`,
        headers: {
          authorization: `Bearer ${sessionToken}`,
          accept: 'application/pdf'
        }
      };

      const response = await netlifyApiHandler(event, {});
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe('application/pdf');
      expect(response.headers['content-disposition']).toBe(
        `attachment; filename="mk-ticket-${testReference}.pdf"`
      );
      expect(response.isBase64Encoded).toBe(true);

      const decodedPdf = Buffer.from(response.body, 'base64');
      expect(decodedPdf.subarray(0, 5).toString()).toBe('%PDF-');
      expect(decodedPdf.toString('latin1')).toContain('%%EOF');
      expect(decodedPdf.byteLength).toBeGreaterThan(5_000);

      // Verify structural validity: every FlateDecode stream decompresses cleanly without corruption
      const pdfString = decodedPdf.toString('binary');
      const streamObjectRegex = /<<([\s\S]*?)>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g;
      let match;
      let totalFlateStreams = 0;
      let decompressedFlateStreams = 0;

      while ((match = streamObjectRegex.exec(pdfString)) !== null) {
        const dict = match[1];
        if (dict.includes('/FlateDecode')) {
          totalFlateStreams++;
          try {
            zlib.inflateSync(Buffer.from(match[2], 'binary'));
            decompressedFlateStreams++;
          } catch {}
        }
      }

      expect(totalFlateStreams).toBeGreaterThan(0);
      expect(decompressedFlateStreams).toBe(totalFlateStreams);
    });

    it('preserves standard JSON format without Base64 encoding for ordinary API requests', async () => {
      const event = {
        httpMethod: 'GET',
        path: '/api/profile',
        headers: {
          authorization: `Bearer ${sessionToken}`,
          accept: 'application/json'
        }
      };

      const response = await netlifyApiHandler(event, {});
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('application/json');
      expect(response.isBase64Encoded).toBe(false);

      const json = JSON.parse(response.body);
      expect(json.profile).toBeDefined();
      expect(json.profile.email).toBe('pdf-customer@example.test');
    });

    it('returns 409 when booking is not CONFIRMED or payment is not VERIFIED', async () => {
      const pendingRef = `MK-PEND-${randomUUID().slice(0, 6).toUpperCase()}`;
      await firestore.collection('bookings').doc(pendingRef).set({
        reference: pendingRef,
        tripId: CANONICAL_TRIP_ID,
        userId: customerUid,
        customerId: customerUid,
        status: 'PENDING',
        payment: { status: 'PENDING' },
        passengers: [{ seatNumber: 2, fullName: 'Pending Passenger' }],
        createdAt: new Date(),
        updatedAt: new Date()
      });

      try {
        const response = await request(app)
          .get(`/api/tickets/${encodeURIComponent(pendingRef)}/download`)
          .set('Authorization', `Bearer ${sessionToken}`);
        expect(response.status).toBe(409);
      } finally {
        await firestore.collection('bookings').doc(pendingRef).delete().catch(() => {});
      }
    });
  });
});
