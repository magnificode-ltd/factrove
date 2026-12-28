-- Customer-level billing ownership and operator-verified legacy history live
-- outside checkout purchase intents, so provider snapshots cannot claim them.
-- Rollout prerequisite: operators must audit existing paid customers' full Paddle
-- history and backfill billing_customer_ownership for affected owners before portal
-- sessions are enabled. This migration creates no ownership rows automatically,
-- and the portal keeps its full-history gate instead of inferring ownership.

-- CreateTable
CREATE TABLE "billing_customer_ownership" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_customer_id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_customer_ownership_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_verified_history" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_transaction_id" TEXT NOT NULL,
    "provider_customer_id" TEXT NOT NULL,
    "provider_subscription_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "billing_verified_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "billing_customer_ownership_provider_provider_customer_id_key" ON "billing_customer_ownership"("provider", "provider_customer_id");

-- CreateIndex
CREATE INDEX "billing_customer_ownership_organization_id_idx" ON "billing_customer_ownership"("organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_verified_history_provider_provider_transaction_id_key" ON "billing_verified_history"("provider", "provider_transaction_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_verified_history_provider_provider_subscription_id_key" ON "billing_verified_history"("provider", "provider_subscription_id");

-- CreateIndex
CREATE INDEX "billing_verified_history_organization_id_idx" ON "billing_verified_history"("organization_id");

-- AddForeignKey
ALTER TABLE "billing_customer_ownership" ADD CONSTRAINT "billing_customer_ownership_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "billing_verified_history" ADD CONSTRAINT "billing_verified_history_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Move legacy operator-verified mappings into durable per-transaction history without
-- granting customer-level portal access. The data-modifying CTE is atomic and deletes
-- only purchase intents whose history row was actually copied.
WITH copied_history AS (
    INSERT INTO "billing_verified_history" ("id", "organization_id", "provider", "provider_transaction_id", "provider_customer_id", "provider_subscription_id", "created_at")
    SELECT md5("organization_id" || "provider" || "provider_transaction_id"), "organization_id", "provider", "provider_transaction_id", "provider_customer_id", "provider_subscription_id", CURRENT_TIMESTAMP
    FROM "billing_checkout_intent"
    WHERE "status" = 'ownership_verified' AND "provider_customer_id" IS NOT NULL
    ON CONFLICT DO NOTHING
    RETURNING "organization_id", "provider", "provider_transaction_id", "provider_customer_id", "provider_subscription_id"
)
DELETE FROM "billing_checkout_intent" AS intent
WHERE intent."status" = 'ownership_verified'
  AND intent."provider_customer_id" IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM copied_history AS copied
    WHERE copied."organization_id" = intent."organization_id"
      AND copied."provider" = intent."provider"
      AND copied."provider_transaction_id" = intent."provider_transaction_id"
      AND copied."provider_customer_id" = intent."provider_customer_id"
      AND copied."provider_subscription_id" IS NOT DISTINCT FROM intent."provider_subscription_id"
  );

-- Move synthetic subscription witnesses out of purchase intents into durable verified history.
-- The data-modifying CTE is atomic and deletes only intents whose witness row was copied.
WITH copied_subscription_witnesses AS (
    INSERT INTO "billing_verified_history" ("id", "organization_id", "provider", "provider_transaction_id", "provider_customer_id", "provider_subscription_id", "created_at")
    SELECT md5("organization_id" || "provider" || "provider_transaction_id"), "organization_id", "provider", "provider_transaction_id", "provider_customer_id", "provider_subscription_id", CURRENT_TIMESTAMP
    FROM "billing_checkout_intent"
    WHERE "status" = 'completed'
      AND "provider_transaction_id" LIKE 'legacy-subscription:%'
      AND "provider_customer_id" IS NOT NULL
    ON CONFLICT DO NOTHING
    RETURNING "organization_id", "provider", "provider_transaction_id", "provider_customer_id", "provider_subscription_id"
)
DELETE FROM "billing_checkout_intent" AS intent
WHERE intent."status" = 'completed'
  AND intent."provider_transaction_id" LIKE 'legacy-subscription:%'
  AND intent."provider_customer_id" IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM copied_subscription_witnesses AS copied
    WHERE copied."organization_id" = intent."organization_id"
      AND copied."provider" = intent."provider"
      AND copied."provider_transaction_id" = intent."provider_transaction_id"
      AND copied."provider_customer_id" = intent."provider_customer_id"
      AND copied."provider_subscription_id" IS NOT DISTINCT FROM intent."provider_subscription_id"
  );

-- Operator-audited migration for legacy invoice mappings written by the previous
-- operator tool as completed purchase intents with no subscription ID or checkout items.
-- Ambiguous rows are moved only when their transaction ID is explicitly audited; genuine
-- detached purchases remain checkout intents and keep their dispatch guard.
WITH audited_legacy_invoice_transactions ("provider_transaction_id") AS (
    VALUES ('txn_legacy_invoice')
),
copied_legacy_invoice_mappings AS (
    INSERT INTO "billing_verified_history" ("id", "organization_id", "provider", "provider_transaction_id", "provider_customer_id", "provider_subscription_id", "created_at")
    SELECT md5(intent."organization_id" || intent."provider" || intent."provider_transaction_id"), intent."organization_id", intent."provider", intent."provider_transaction_id", intent."provider_customer_id", intent."provider_subscription_id", CURRENT_TIMESTAMP
    FROM "billing_checkout_intent" AS intent
    JOIN audited_legacy_invoice_transactions AS audited
      ON audited."provider_transaction_id" = intent."provider_transaction_id"
    WHERE intent."status" = 'completed'
      AND intent."provider_subscription_id" IS NULL
      AND intent."provider_customer_id" IS NOT NULL
      AND intent."transaction_dispatched" = false
      AND intent."expected_items" IS NULL
    ON CONFLICT DO NOTHING
    RETURNING "organization_id", "provider", "provider_transaction_id", "provider_customer_id", "provider_subscription_id"
)
DELETE FROM "billing_checkout_intent" AS intent
WHERE EXISTS (
    SELECT 1
    FROM copied_legacy_invoice_mappings AS copied
    WHERE copied."organization_id" = intent."organization_id"
      AND copied."provider" = intent."provider"
      AND copied."provider_transaction_id" = intent."provider_transaction_id"
      AND copied."provider_customer_id" = intent."provider_customer_id"
      AND copied."provider_subscription_id" IS NOT DISTINCT FROM intent."provider_subscription_id"
  );
