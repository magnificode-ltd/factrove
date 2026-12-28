-- AlterTable
ALTER TABLE "billing_checkout_intent" ADD COLUMN "transaction_dispatched" BOOLEAN NOT NULL DEFAULT false;

-- Rows written before dispatch tracking may have reached Paddle when a customer was persisted,
-- a real transaction id was stored, or checkout items were resolved. Only a missing customer plus
-- a placeholder attempt id proves no transaction POST was sent.
UPDATE "billing_checkout_intent"
SET "transaction_dispatched" = true
WHERE (
  "status" = 'creating'
  AND (
    "provider_customer_id" IS NOT NULL
    OR LEFT("provider_transaction_id", 9) <> 'creating_'
  )
)
OR (
  "status" = 'completed'
  AND (
    "provider_subscription_id" IS NOT NULL
    OR "expected_items" IS NOT NULL
  )
);
