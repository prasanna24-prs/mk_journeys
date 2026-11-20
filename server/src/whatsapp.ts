import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  Prisma,
  WhatsAppNotificationEvent,
  WhatsAppNotificationStatus,
  WhatsAppRecipientType
} from '@prisma/client';
import { config, hasWhatsAppConfiguration } from './config.js';
import { prisma } from './db.js';

const maxAttempts = 5;
const leaseDurationMs = 5 * 60 * 1000;

class CloudApiError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
    public readonly errorCode: string
  ) {
    super(message);
  }
}

export async function enqueueWhatsAppNotification(
  tx: Prisma.TransactionClient,
  input: {
    bookingId: string;
    recipientType: WhatsAppRecipientType;
    recipientUserId?: string;
    event: WhatsAppNotificationEvent;
    eventValue?: string;
    dedupeKey: string;
  }
): Promise<void> {
  if (config.nodeEnv !== 'production' || !hasWhatsAppConfiguration) return;
  await tx.whatsAppNotification.create({
    data: {
      bookingId: input.bookingId,
      recipientType: input.recipientType,
      ...(input.recipientUserId ? { recipientUserId: input.recipientUserId } : {}),
      event: input.event,
      eventValue: input.eventValue,
      dedupeKey: input.dedupeKey
    }
  });
}

function eventLabel(event: WhatsAppNotificationEvent): string {
  switch (event) {
    case WhatsAppNotificationEvent.BOOKING_REQUESTED:
      return 'New booking request';
    case WhatsAppNotificationEvent.BOOKING_STATUS:
      return 'Booking update';
    case WhatsAppNotificationEvent.PAYMENT_STATUS:
      return 'Payment update';
    case WhatsAppNotificationEvent.TICKET_ISSUED:
      return 'Digital ticket issued';
  }
}

function recordErrorCode(error: unknown): string {
  return error instanceof CloudApiError ? error.errorCode : 'network_error';
}

export async function sendApprovedTemplate(
  notificationId: string,
  to: string,
  event: WhatsAppNotificationEvent,
  reference: string,
  value: string
): Promise<string> {
  const response = await fetch(
    `https://graph.facebook.com/${config.whatsappApiVersion}/${config.whatsappPhoneNumberId}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.whatsappAccessToken}`,
        'Content-Type': 'application/json'
      },
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: config.whatsappTemplateName,
          language: { code: config.whatsappTemplateLanguage },
          components: [{
            type: 'body',
            parameters: [
              { type: 'text', text: eventLabel(event) },
              { type: 'text', text: reference },
              { type: 'text', text: value }
            ]
          }]
        },
        biz_opaque_callback_data: notificationId
      })
    }
  );
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new CloudApiError('WhatsApp returned an invalid response.', response.status === 429, `http_${response.status}`);
  }
  const body = payload && typeof payload === 'object' ? payload as {
    messages?: Array<{ id?: unknown }>;
    error?: { code?: unknown };
  } : {};
  if (!response.ok) {
    const rawProviderCode = typeof body.error?.code === 'number' || typeof body.error?.code === 'string'
      ? String(body.error.code)
      : `http_${response.status}`;
    const providerCode = /^[A-Za-z0-9_-]{1,64}$/.test(rawProviderCode) ? rawProviderCode : `http_${response.status}`;
    const retryable = response.status === 429;
    throw new CloudApiError('WhatsApp delivery failed.', retryable, providerCode);
  }
  const messageId = body.messages?.[0]?.id;
  if (typeof messageId !== 'string' || !messageId) {
    throw new CloudApiError('WhatsApp response did not include a message identifier.', false, 'missing_message_id');
  }
  return messageId;
}

export async function processWhatsAppQueueOnce(): Promise<boolean> {
  if (config.nodeEnv !== 'production' || !hasWhatsAppConfiguration) return false;
  const now = new Date();
  const notification = await prisma.whatsAppNotification.findFirst({
    where: {
      nextAttemptAt: { lte: now },
      OR: [
        {
          status: { in: [WhatsAppNotificationStatus.QUEUED, WhatsAppNotificationStatus.RETRY] },
          attempts: { lt: maxAttempts }
        },
        { status: WhatsAppNotificationStatus.SENDING }
      ]
    },
    orderBy: [{ nextAttemptAt: 'asc' }, { createdAt: 'asc' }],
    include: {
      booking: { include: { user: { select: { phone: true } } } },
      recipient: { select: { phone: true } }
    }
  });
  if (!notification) return false;
  if (notification.status === WhatsAppNotificationStatus.SENDING) {
    await prisma.whatsAppNotification.updateMany({
      where: { id: notification.id, status: WhatsAppNotificationStatus.SENDING, attempts: notification.attempts },
      data: {
        status: WhatsAppNotificationStatus.FAILED,
        failedAt: new Date(),
        lastErrorCode: 'delivery_outcome_unknown'
      }
    });
    return true;
  }

  const claimed = await prisma.whatsAppNotification.updateMany({
    where: { id: notification.id, status: notification.status, attempts: notification.attempts },
    data: {
      status: WhatsAppNotificationStatus.SENDING,
      attempts: { increment: 1 },
      nextAttemptAt: new Date(now.getTime() + leaseDurationMs)
    }
  });
  if (!claimed.count) return true;

  const attempts = notification.attempts + 1;
  try {
    if (!notification.booking) throw new CloudApiError('Booking is no longer available.', false, 'booking_missing');
    const to = notification.recipientType === WhatsAppRecipientType.ADMIN
      ? config.whatsappAdminTo
      : notification.recipient?.phone.replace(/\D/g, '') || '';
    if (!/^[1-9]\d{6,14}$/.test(to)) {
      throw new CloudApiError('Recipient phone number is unavailable or invalid.', false, 'recipient_invalid');
    }
    const value = notification.eventValue || notification.booking.status;
    const messageId = await sendApprovedTemplate(
      notification.id,
      to,
      notification.event,
      notification.booking.reference,
      value
    );
    await prisma.whatsAppNotification.updateMany({
      where: {
        id: notification.id,
        status: WhatsAppNotificationStatus.SENDING,
        attempts
      },
      data: {
        status: WhatsAppNotificationStatus.SENT,
        providerMessageId: messageId,
        sentAt: new Date(),
        failedAt: null,
        lastErrorCode: null
      }
    });
  } catch (error) {
    const retryable = error instanceof CloudApiError && error.retryable;
    const failed = !retryable || attempts >= maxAttempts;
    const delayMs = Math.min(15 * 60 * 1000, 30 * 1000 * (2 ** (attempts - 1)));
    await prisma.whatsAppNotification.updateMany({
      where: { id: notification.id, status: WhatsAppNotificationStatus.SENDING },
      data: {
        status: failed ? WhatsAppNotificationStatus.FAILED : WhatsAppNotificationStatus.RETRY,
        nextAttemptAt: new Date(Date.now() + delayMs),
        failedAt: failed ? new Date() : null,
        lastErrorCode: recordErrorCode(error)
      }
    });
    console.error('WhatsApp notification attempt failed.', {
      notificationId: notification.id,
      attempt: attempts,
      status: failed ? 'failed' : 'retry'
    });
  }
  return true;
}

function statusFromProvider(value: string): WhatsAppNotificationStatus | null {
  switch (value) {
    case 'sent': return WhatsAppNotificationStatus.SENT;
    case 'delivered': return WhatsAppNotificationStatus.DELIVERED;
    case 'read': return WhatsAppNotificationStatus.READ;
    case 'failed': return WhatsAppNotificationStatus.FAILED;
    default: return null;
  }
}

function allowedPreviousStatuses(status: WhatsAppNotificationStatus): WhatsAppNotificationStatus[] {
  switch (status) {
    case WhatsAppNotificationStatus.SENT:
      return [
        WhatsAppNotificationStatus.QUEUED,
        WhatsAppNotificationStatus.SENDING,
        WhatsAppNotificationStatus.RETRY,
        WhatsAppNotificationStatus.FAILED
      ];
    case WhatsAppNotificationStatus.DELIVERED:
      return [
        WhatsAppNotificationStatus.SENT,
        WhatsAppNotificationStatus.QUEUED,
        WhatsAppNotificationStatus.SENDING,
        WhatsAppNotificationStatus.RETRY,
        WhatsAppNotificationStatus.FAILED
      ];
    case WhatsAppNotificationStatus.READ:
      return [
        WhatsAppNotificationStatus.SENT,
        WhatsAppNotificationStatus.DELIVERED,
        WhatsAppNotificationStatus.QUEUED,
        WhatsAppNotificationStatus.SENDING,
        WhatsAppNotificationStatus.RETRY,
        WhatsAppNotificationStatus.FAILED
      ];
    case WhatsAppNotificationStatus.FAILED:
      return [
        WhatsAppNotificationStatus.QUEUED,
        WhatsAppNotificationStatus.SENDING,
        WhatsAppNotificationStatus.RETRY,
        WhatsAppNotificationStatus.SENT
      ];
    default:
      return [];
  }
}

export function verifyWhatsAppWebhookSignature(rawBody: Buffer | undefined, signature: string | undefined): boolean {
  if (!rawBody || !signature || !config.whatsappAppSecret) return false;
  const expected = `sha256=${createHmac('sha256', config.whatsappAppSecret).update(rawBody).digest('hex')}`;
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(signature);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

export function verifyWhatsAppWebhookChallenge(mode: string | undefined, token: string | undefined): boolean {
  if (mode !== 'subscribe' || !token || !config.whatsappVerifyToken) return false;
  const expected = Buffer.from(config.whatsappVerifyToken);
  const supplied = Buffer.from(token);
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export async function processWhatsAppWebhook(body: unknown): Promise<void> {
  if (!body || typeof body !== 'object') return;
  const entries = (body as { entry?: unknown }).entry;
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const changes = (entry as { changes?: unknown }).changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      if (!change || typeof change !== 'object') continue;
      const value = (change as { value?: unknown }).value;
      if (!value || typeof value !== 'object') continue;
      const statuses = (value as { statuses?: unknown }).statuses;
      if (!Array.isArray(statuses)) continue;
      for (const statusRecord of statuses) {
        if (!statusRecord || typeof statusRecord !== 'object') continue;
        const statusData = statusRecord as { id?: unknown; status?: unknown; errors?: unknown; biz_opaque_callback_data?: unknown };
        if (typeof statusData.id !== 'string' || statusData.id.length > 150 || typeof statusData.status !== 'string') continue;
        const status = statusFromProvider(statusData.status);
        if (!status) continue;
        const notificationId = typeof statusData.biz_opaque_callback_data === 'string' &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(statusData.biz_opaque_callback_data)
          ? statusData.biz_opaque_callback_data
          : undefined;
        const providerError = Array.isArray(statusData.errors) ? statusData.errors[0] : undefined;
        const rawProviderCode = providerError && typeof providerError === 'object' && 'code' in providerError
          ? providerError.code
          : undefined;
        const providerCode = typeof rawProviderCode === 'string' || typeof rawProviderCode === 'number'
          ? String(rawProviderCode)
          : undefined;
        const safeProviderCode = providerCode && /^[A-Za-z0-9_-]{1,32}$/.test(providerCode) ? providerCode : undefined;
        await prisma.whatsAppNotification.updateMany({
          where: {
            status: { in: allowedPreviousStatuses(status) },
            OR: [
              { providerMessageId: statusData.id },
              ...(notificationId ? [{ id: notificationId }] : [])
            ]
          },
          data: {
            status,
            providerMessageId: statusData.id,
            ...(status === WhatsAppNotificationStatus.SENT ? { sentAt: new Date() } : {}),
            ...(status === WhatsAppNotificationStatus.DELIVERED ? { deliveredAt: new Date() } : {}),
            ...(status === WhatsAppNotificationStatus.READ ? { readAt: new Date() } : {}),
            failedAt: status === WhatsAppNotificationStatus.FAILED ? new Date() : null,
            lastErrorCode: status === WhatsAppNotificationStatus.FAILED
              ? (safeProviderCode === undefined ? 'provider_failed' : `provider_${safeProviderCode}`).slice(0, 64)
              : null
          }
        });
      }
    }
  }
}

export function startWhatsAppWorker(): () => Promise<void> {
  if (config.nodeEnv !== 'production' || !hasWhatsAppConfiguration) return async () => undefined;
  let activeRun: Promise<void> | null = null;
  const run = () => {
    if (activeRun) return;
    activeRun = processWhatsAppQueueOnce()
      .then(() => undefined)
      .catch((error: unknown) => {
        const name = error instanceof Error ? error.name : 'UnknownError';
        console.error('WhatsApp queue processing failed.', { name });
      })
      .finally(() => { activeRun = null; });
  };
  const timer = setInterval(run, 5000);
  timer.unref();
  run();
  return async () => {
    clearInterval(timer);
    if (activeRun) await activeRun;
  };
}
