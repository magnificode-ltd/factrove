-- Deterministic dispatch evidence for checkout intents created before dispatch tracking shipped.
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
