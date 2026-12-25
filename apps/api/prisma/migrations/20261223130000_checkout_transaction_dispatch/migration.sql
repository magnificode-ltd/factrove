-- AlterTable
ALTER TABLE "billing_checkout_intent" ADD COLUMN "transaction_dispatched" BOOLEAN NOT NULL DEFAULT false;

-- Creating attempts written before dispatch tracking may have reached Paddle when a customer
-- was persisted or a real transaction id was stored. Only a missing customer plus a placeholder
-- attempt id proves no transaction POST was sent.
UPDATE "billing_checkout_intent"
SET "transaction_dispatched" = true
WHERE "status" = 'creating'
  AND (
    "provider_customer_id" IS NOT NULL
    OR LEFT("provider_transaction_id", 9) <> 'creating_'
  );
