-- Customer-level billing ownership and operator-verified legacy history live
-- outside checkout purchase intents, so provider snapshots cannot claim them.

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

-- Move operator-verified rows out of purchase intents into the durable ownership and history tables.
INSERT INTO "billing_customer_ownership" ("id", "organization_id", "provider", "provider_customer_id", "source", "created_at", "updated_at")
SELECT DISTINCT md5("organization_id" || "provider" || "provider_customer_id"), "organization_id", "provider", "provider_customer_id", 'operator_review', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "billing_checkout_intent"
WHERE "status" = 'ownership_verified' AND "provider_customer_id" IS NOT NULL;

INSERT INTO "billing_verified_history" ("id", "organization_id", "provider", "provider_transaction_id", "provider_customer_id", "provider_subscription_id", "created_at")
SELECT md5("organization_id" || "provider" || "provider_transaction_id"), "organization_id", "provider", "provider_transaction_id", "provider_customer_id", "provider_subscription_id", CURRENT_TIMESTAMP
FROM "billing_checkout_intent"
WHERE "status" = 'ownership_verified' AND "provider_customer_id" IS NOT NULL;

DELETE FROM "billing_checkout_intent" WHERE "status" = 'ownership_verified';
