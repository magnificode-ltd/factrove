ALTER TABLE "billing_checkout_intent" ADD COLUMN "send_deadline_at" TIMESTAMPTZ(3);

UPDATE "billing_checkout_intent"
SET "send_deadline_at" = "updated_at" + INTERVAL '15 minutes'
WHERE "status" = 'creating'
  AND "transaction_dispatched" = true
  AND "send_deadline_at" IS NULL;
