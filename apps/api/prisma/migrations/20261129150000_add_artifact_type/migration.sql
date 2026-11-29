-- Artifact kind. Existing rows are backfilled to general. New rows default to general.
CREATE TYPE "artifact_type" AS ENUM ('tech_spec', 'general');

ALTER TABLE "artifact" ADD COLUMN "type" "artifact_type";

UPDATE "artifact" SET "type" = 'general' WHERE "type" IS NULL;

ALTER TABLE "artifact" ALTER COLUMN "type" SET DEFAULT 'general';
ALTER TABLE "artifact" ALTER COLUMN "type" SET NOT NULL;
