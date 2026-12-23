ALTER TABLE "subscription" ADD COLUMN "pending_dispatch_deadline_at" TIMESTAMPTZ(3);

UPDATE "subscription"
SET "pending_dispatch_deadline_at" = "pending_seat_limit_at" + INTERVAL '15 minutes'
WHERE "pending_seat_limit" IS NOT NULL
  AND "pending_seat_limit_at" IS NOT NULL
  AND "pending_dispatch_deadline_at" IS NULL;
