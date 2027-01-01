-- Server-side record of a session created by a Google sign-in with an allowed hosted domain.
CREATE TABLE "google_sign_in" (
    "session_id" TEXT NOT NULL,
    "hosted_domain" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "google_sign_in_pkey" PRIMARY KEY ("session_id")
);

ALTER TABLE "google_sign_in" ADD CONSTRAINT "google_sign_in_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- People an owner removed. They do not join that organization automatically again.
CREATE TABLE "organization_join_block" (
    "organization_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organization_join_block_pkey" PRIMARY KEY ("organization_id","user_id")
);

CREATE INDEX "organization_join_block_user_id_idx" ON "organization_join_block"("user_id");

ALTER TABLE "organization_join_block" ADD CONSTRAINT "organization_join_block_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "organization_join_block" ADD CONSTRAINT "organization_join_block_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Removals made before this migration are in the removal audit. Block those people too,
-- unless their account is gone or they are a member of that organization again.
INSERT INTO "organization_join_block" ("organization_id", "user_id", "created_at")
SELECT audit."organization_id", audit."removed_user_id", max(audit."created_at")
FROM "member_removal_audit" AS audit
JOIN "user" AS removed ON removed."id" = audit."removed_user_id"
WHERE NOT EXISTS (
    SELECT 1 FROM "member"
    WHERE "member"."organizationId" = audit."organization_id"
      AND "member"."userId" = audit."removed_user_id"
)
GROUP BY audit."organization_id", audit."removed_user_id"
ON CONFLICT DO NOTHING;

-- An invitation last sent before an earlier removal must not bring that person back.
-- A resend changes only lastSentAt.
UPDATE "invitation" AS i
SET "status" = 'canceled', "tokenHash" = NULL
FROM "member_removal_audit" AS a
JOIN "user" AS u ON u."id" = a."removed_user_id"
WHERE i."organizationId" = a."organization_id"
  AND lower(i."email") = lower(u."email")
  AND i."status" IN ('pending', 'expired')
  AND COALESCE(i."lastSentAt", i."createdAt") < (a."created_at" AT TIME ZONE 'UTC')
  AND NOT EXISTS (
    SELECT 1 FROM "member" AS m
    WHERE m."organizationId" = a."organization_id" AND m."userId" = u."id"
  );
