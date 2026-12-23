ALTER TABLE "subscription" ADD COLUMN "pending_dispatch_may_have_sent" BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE "subscription"
SET "pending_dispatch_may_have_sent" = TRUE
WHERE "pending_seat_limit" IS NOT NULL
  AND "pending_seat_limit_at" IS NOT NULL
  AND "pending_dispatch_deadline_at" IS NOT NULL;
