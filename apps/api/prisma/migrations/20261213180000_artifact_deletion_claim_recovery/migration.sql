-- A deletion claim records when it was taken and, for a member-removal
-- delete, which audit row should learn that the artifact was removed.
-- A claim older than 60 seconds can be replaced. A live claim cannot.

ALTER TABLE "artifact" ADD COLUMN "deletion_claimed_at" TIMESTAMPTZ(3);
ALTER TABLE "artifact" ADD COLUMN "deletion_audit_id" UUID;
