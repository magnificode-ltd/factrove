-- Access records for an organization. These tables stay empty unless another writer fills them.
-- apps/api does not read or write them.

-- CreateEnum
CREATE TYPE "billing_interval" AS ENUM ('month', 'year');

-- CreateEnum
CREATE TYPE "subscription_status" AS ENUM ('active', 'past_due', 'paused', 'canceled');

-- CreateTable
CREATE TABLE "subscription" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_customer_id" TEXT,
    "provider_subscription_id" TEXT,
    "status" "subscription_status" NOT NULL,
    "plan_key" TEXT NOT NULL,
    "interval" "billing_interval" NOT NULL,
    "seats" INTEGER NOT NULL,
    "extra_seats" INTEGER NOT NULL DEFAULT 0,
    "provider_updated_at" TIMESTAMPTZ(3),
    "deletes_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "subscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_event" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "provider_updated_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_notice" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "sent_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_notice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_grant_run" (
    "id" TEXT NOT NULL,
    "ran_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_grant_run_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "subscription_organization_id_key" ON "subscription"("organization_id");

-- CreateIndex
CREATE INDEX "subscription_deletes_at_idx" ON "subscription"("deletes_at");

-- CreateIndex
CREATE INDEX "subscription_provider_subscription_id_idx" ON "subscription"("provider_subscription_id");

-- CreateIndex
CREATE INDEX "billing_event_organization_id_idx" ON "billing_event"("organization_id");

-- CreateIndex
CREATE INDEX "billing_event_created_at_idx" ON "billing_event"("created_at");

-- CreateIndex
CREATE UNIQUE INDEX "billing_notice_organization_id_kind_key" ON "billing_notice"("organization_id", "kind");

-- AddForeignKey
ALTER TABLE "subscription" ADD CONSTRAINT "subscription_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_event" ADD CONSTRAINT "billing_event_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_notice" ADD CONSTRAINT "billing_notice_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
