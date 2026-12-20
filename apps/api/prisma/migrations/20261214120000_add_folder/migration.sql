-- Folders are metadata. Existing artifact rows stay at the root (folder_id NULL).
-- No backfill. Object keys are not read or written.

CREATE TABLE "folder" (
    "id" UUID NOT NULL,
    "creator_user_id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "access_type" "access_type" NOT NULL,
    "parent_id" UUID,
    "name" VARCHAR(120) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "folder_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "folder_org_access_parent_idx" ON "folder"("organization_id", "access_type", "parent_id");

-- Case-insensitive sibling names. Root and nested siblings are separate indexes
-- because a partial unique index cannot use NULL parent_id as a key.
-- Private names are unique per creator. Org-shared names are unique per organization.
-- A private folder and an org-shared folder may use the same name.

CREATE UNIQUE INDEX "folder_private_root_name_idx"
    ON "folder" ("organization_id", "creator_user_id", lower("name"))
    WHERE "access_type" = 'private'::"access_type" AND "parent_id" IS NULL;

CREATE UNIQUE INDEX "folder_private_parent_name_idx"
    ON "folder" ("organization_id", "creator_user_id", "parent_id", lower("name"))
    WHERE "access_type" = 'private'::"access_type" AND "parent_id" IS NOT NULL;

CREATE UNIQUE INDEX "folder_org_root_name_idx"
    ON "folder" ("organization_id", lower("name"))
    WHERE "access_type" = 'org_shared'::"access_type" AND "parent_id" IS NULL;

CREATE UNIQUE INDEX "folder_org_parent_name_idx"
    ON "folder" ("organization_id", "parent_id", lower("name"))
    WHERE "access_type" = 'org_shared'::"access_type" AND "parent_id" IS NOT NULL;

ALTER TABLE "folder" ADD CONSTRAINT "folder_creator_user_id_fkey"
    FOREIGN KEY ("creator_user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "folder" ADD CONSTRAINT "folder_organization_id_fkey"
    FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "folder" ADD CONSTRAINT "folder_parent_id_fkey"
    FOREIGN KEY ("parent_id") REFERENCES "folder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "artifact" ADD COLUMN "folder_id" UUID;

CREATE INDEX "artifact_folder_id_idx" ON "artifact"("folder_id");

ALTER TABLE "artifact" ADD CONSTRAINT "artifact_folder_id_fkey"
    FOREIGN KEY ("folder_id") REFERENCES "folder"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
