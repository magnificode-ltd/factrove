-- A deletion claim is final. Each removal that chooses the artifact is linked
-- here, so finishing can record the outcome on every one of those audits.
-- The single deletion_audit_id column kept only the first removal.

CREATE TABLE "artifact_deletion_audit" (
    "artifact_id" UUID NOT NULL,
    "audit_id" UUID NOT NULL,

    CONSTRAINT "artifact_deletion_audit_pkey" PRIMARY KEY ("artifact_id", "audit_id")
);

INSERT INTO "artifact_deletion_audit" ("artifact_id", "audit_id")
SELECT "id", "deletion_audit_id"
FROM "artifact"
WHERE "deletion_audit_id" IS NOT NULL;

ALTER TABLE "artifact" DROP COLUMN "deletion_audit_id";

ALTER TABLE "artifact_deletion_audit"
    ADD CONSTRAINT "artifact_deletion_audit_artifact_id_fkey"
    FOREIGN KEY ("artifact_id") REFERENCES "artifact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "artifact_deletion_audit"
    ADD CONSTRAINT "artifact_deletion_audit_audit_id_fkey"
    FOREIGN KEY ("audit_id") REFERENCES "member_removal_audit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
