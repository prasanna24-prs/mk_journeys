CREATE TYPE "WhatsAppRecipientType" AS ENUM ('ADMIN', 'CUSTOMER');
CREATE TYPE "WhatsAppNotificationEvent" AS ENUM ('BOOKING_REQUESTED', 'BOOKING_STATUS', 'PAYMENT_STATUS', 'TICKET_ISSUED');
CREATE TYPE "WhatsAppNotificationStatus" AS ENUM ('QUEUED', 'SENDING', 'SENT', 'DELIVERED', 'READ', 'RETRY', 'FAILED');

ALTER TABLE "Booking"
ADD COLUMN "whatsappConsentAt" TIMESTAMP(3);

CREATE TABLE "WhatsAppNotification" (
    "id" UUID NOT NULL,
    "bookingId" UUID,
    "recipientType" "WhatsAppRecipientType" NOT NULL,
    "event" "WhatsAppNotificationEvent" NOT NULL,
    "eventValue" VARCHAR(40),
    "status" "WhatsAppNotificationStatus" NOT NULL DEFAULT 'QUEUED',
    "dedupeKey" VARCHAR(200) NOT NULL,
    "providerMessageId" VARCHAR(150),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "lastErrorCode" VARCHAR(64),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "recipientUserId" UUID,

    CONSTRAINT "WhatsAppNotification_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WhatsAppNotification_dedupeKey_key" ON "WhatsAppNotification"("dedupeKey");
CREATE UNIQUE INDEX "WhatsAppNotification_providerMessageId_key" ON "WhatsAppNotification"("providerMessageId");
CREATE INDEX "WhatsAppNotification_status_nextAttemptAt_idx" ON "WhatsAppNotification"("status", "nextAttemptAt");
CREATE INDEX "WhatsAppNotification_bookingId_createdAt_idx" ON "WhatsAppNotification"("bookingId", "createdAt");

ALTER TABLE "WhatsAppNotification"
ADD CONSTRAINT "WhatsAppNotification_bookingId_fkey"
FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "WhatsAppNotification"
ADD CONSTRAINT "WhatsAppNotification_recipientUserId_fkey"
FOREIGN KEY ("recipientUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
