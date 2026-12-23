ALTER TABLE "subscription" ADD COLUMN "pending_operation_id" TEXT;
ALTER TABLE "subscription" ADD COLUMN "pending_settled_at" TIMESTAMPTZ(3);

UPDATE "subscription"
SET "pending_operation_id" = 'legacy-' || "id"
WHERE "pending_seat_limit" IS NOT NULL AND "pending_operation_id" IS NULL;
