import { createHmac } from 'node:crypto';
import { WhatsAppNotificationEvent, WhatsAppNotificationStatus } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { updateMany } = vi.hoisted(() => ({
  updateMany: vi.fn().mockResolvedValue({ count: 1 })
}));

vi.mock('../src/db.js', () => ({
  prisma: { whatsAppNotification: { updateMany } }
}));

const accessToken = 'test-access-token-only';
const appSecret = 'test-app-secret-only';
const verifyToken = 'test-webhook-verification-token-placeholder-012345';

function configureMockWhatsAppEnvironment(): void {
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('WHATSAPP_ENABLED', 'true');
  vi.stubEnv('WHATSAPP_ACCESS_TOKEN', accessToken);
  vi.stubEnv('WHATSAPP_PHONE_NUMBER_ID', '123456789');
  vi.stubEnv('WHATSAPP_WEBHOOK_VERIFY_TOKEN', verifyToken);
  vi.stubEnv('WHATSAPP_APP_SECRET', appSecret);
  vi.stubEnv('WHATSAPP_TEMPLATE_NAME', 'mk_booking_update');
  vi.stubEnv('WHATSAPP_TEMPLATE_LANGUAGE', 'en');
  vi.stubEnv('WHATSAPP_ADMIN_TO', '15551234567');
}

describe('official WhatsApp Cloud API integration', () => {
  beforeEach(() => {
    vi.resetModules();
    configureMockWhatsAppEnvironment();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends only an approved template through the official Cloud API endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ messages: [{ id: 'wamid.mock-message-id' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    ));
    vi.stubGlobal('fetch', fetchMock);
    const { sendApprovedTemplate } = await import('../src/whatsapp.js');

    await expect(sendApprovedTemplate(
      'outbox-id',
      '15557654321',
      WhatsAppNotificationEvent.BOOKING_STATUS,
      'MK-ABCDEF012345',
      'CONFIRMED'
    )).resolves.toBe('wamid.mock-message-id');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://graph.facebook.com/v27.0/123456789/messages',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        }),
        body: expect.stringContaining('"name":"mk_booking_update"')
      })
    );
    const requestBody = JSON.parse(fetchMock.mock.calls[0][1].body as string) as Record<string, unknown>;
    expect(requestBody.type).toBe('template');
    expect(requestBody.biz_opaque_callback_data).toBe('outbox-id');
  });

  it('authenticates webhook requests with HMAC and constant-time token comparison', async () => {
    const { verifyWhatsAppWebhookChallenge, verifyWhatsAppWebhookSignature } = await import('../src/whatsapp.js');
    const rawBody = Buffer.from('{"entry":[]}');
    const signature = `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;

    expect(verifyWhatsAppWebhookSignature(rawBody, signature)).toBe(true);
    expect(verifyWhatsAppWebhookSignature(rawBody, 'sha256=invalid')).toBe(false);
    expect(verifyWhatsAppWebhookChallenge('subscribe', verifyToken)).toBe(true);
    expect(verifyWhatsAppWebhookChallenge('subscribe', 'incorrect-token')).toBe(false);
  });

  it('records verified provider statuses against the matching outbox entry', async () => {
    updateMany.mockClear().mockResolvedValue({ count: 1 });
    const { processWhatsAppWebhook } = await import('../src/whatsapp.js');

    await processWhatsAppWebhook({
      entry: [{
        changes: [{
          value: {
            statuses: [{
              id: 'wamid.mock-message-id',
              status: 'delivered',
              biz_opaque_callback_data: '11111111-2222-4333-8444-555555555555'
            }]
          }
        }]
      }]
    });

    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: [
          { providerMessageId: 'wamid.mock-message-id' },
          { id: '11111111-2222-4333-8444-555555555555' }
        ]
      }),
      data: expect.objectContaining({
        status: WhatsAppNotificationStatus.DELIVERED,
        providerMessageId: 'wamid.mock-message-id'
      })
    }));
  });

  it('never processes or sends queued messages outside production', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { processWhatsAppQueueOnce } = await import('../src/whatsapp.js');

    await expect(processWhatsAppQueueOnce()).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
