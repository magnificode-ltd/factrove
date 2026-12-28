-- Deterministic dispatch evidence for checkout intents created before dispatch tracking shipped.
UPDATE "billing_checkout_intent"
SET "transaction_dispatched" = true
WHERE "status" = 'completed'
  AND (
    "provider_subscription_id" IS NOT NULL
    OR "expected_items" IS NOT NULL
  );
