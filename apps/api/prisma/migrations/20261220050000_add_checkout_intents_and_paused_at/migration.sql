-- Owner-authorized checkout intents map a provider transaction to an organization.
-- apps/api does not read or write them.

-- AlterTable
ALTER TABLE "subscription" ADD COLUMN "paused_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "subscription" ADD COLUMN "pending_seat_limit" INTEGER;

-- AlterTable
ALTER TABLE "subscription" ADD COLUMN "pending_seat_limit_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "subscription" ADD COLUMN "pending_plan" TEXT;

-- AlterTable
ALTER TABLE "subscription" ADD COLUMN "pending_interval" TEXT;

-- AlterTable
ALTER TABLE "subscription" ADD COLUMN "pending_extra_seats" INTEGER;

-- AlterTable
ALTER TABLE "subscription" ADD COLUMN "verified_paid_through" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "billing_checkout_intent" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_transaction_id" TEXT NOT NULL,
    "provider_customer_id" TEXT,
    "provider_subscription_id" TEXT,
    "plan" TEXT NOT NULL,
    "interval" "billing_interval" NOT NULL,
    "extra_seats" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'open',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_checkout_intent_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "billing_checkout_intent" ADD COLUMN "expected_items" JSONB;

-- CreateIndex
CREATE INDEX "billing_checkout_intent_organization_id_status_idx" ON "billing_checkout_intent"("organization_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "billing_checkout_intent_provider_provider_transaction_id_key" ON "billing_checkout_intent"("provider", "provider_transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_checkout_intent_provider_provider_subscription_id_key" ON "billing_checkout_intent"("provider", "provider_subscription_id");

-- AddForeignKey
ALTER TABLE "billing_checkout_intent" ADD CONSTRAINT "billing_checkout_intent_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable
ALTER TABLE "billing_event" ADD COLUMN "locked_until" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "billing_event" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "billing_event" ADD COLUMN "next_attempt_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "billing_event" ADD COLUMN "failed_at" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "billing_event_processed_at_next_attempt_at_idx" ON "billing_event"("processed_at", "next_attempt_at");

ALTER TABLE "billing_event" ADD COLUMN "verification_state" JSONB;
