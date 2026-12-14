-- Records an owner removing a member, in the same transaction as the membership
-- delete and the artifact reassignment. The member row is gone afterwards.
-- deleted_artifact_ids is filled after the stored objects are removed.

CREATE TABLE "member_removal_audit" (
    "id" UUID NOT NULL,
    "organization_id" TEXT NOT NULL,
    "actor_user_id" TEXT NOT NULL,
    "actor_member_id" TEXT NOT NULL,
    "removed_user_id" TEXT NOT NULL,
    "removed_member_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "recipient_user_id" TEXT,
    "recipient_member_id" TEXT,
    "private_artifacts" TEXT,
    "artifact_ids" TEXT[] NOT NULL,
    "deleted_artifact_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "artifact_count" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "member_removal_audit_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "member_removal_audit_action_check" CHECK ("action" IN ('transfer', 'delete')),
    CONSTRAINT "member_removal_audit_private_artifacts_check" CHECK (
        "private_artifacts" IS NULL OR "private_artifacts" IN ('keep_private', 'share_with_org')
    ),
    CONSTRAINT "member_removal_audit_count_check" CHECK (
        "artifact_count" >= 0 AND "artifact_count" = cardinality("artifact_ids")
    ),
    CONSTRAINT "member_removal_audit_shape_check" CHECK (
        (
            "action" = 'transfer'
            AND "recipient_user_id" IS NOT NULL
            AND "recipient_member_id" IS NOT NULL
            AND "private_artifacts" IS NOT NULL
        )
        OR (
            "action" = 'delete'
            AND "recipient_user_id" IS NULL
            AND "recipient_member_id" IS NULL
            AND "private_artifacts" IS NULL
        )
    )
);

CREATE INDEX "member_removal_audit_org_removed_idx" ON "member_removal_audit"("organization_id", "removed_member_id");

ALTER TABLE "member_removal_audit" ADD CONSTRAINT "member_removal_audit_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
