-- CreateTable
CREATE TABLE "project" (
    "id" UUID NOT NULL,
    "organization_id" TEXT NOT NULL,
    "created_by_user_id" TEXT NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "repository_provider_domain" VARCHAR(253),
    "repository_id" VARCHAR(255),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "project_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "project_name_check" CHECK ("name" ~ '[^[:space:]]'),
    CONSTRAINT "project_repository_pair_check" CHECK (
        ("repository_provider_domain" IS NULL) = ("repository_id" IS NULL)
    )
);

-- AlterTable
ALTER TABLE "artifact" ADD COLUMN "project_id" UUID;

-- CreateIndex
CREATE INDEX "project_organization_id_idx" ON "project"("organization_id");

-- Referenced by the composite artifact-project foreign key.
CREATE UNIQUE INDEX "project_organization_id_id_key" ON "project"("organization_id", "id");

-- Multiple projects without a repository are allowed. Linked repositories are unique per organization.
CREATE UNIQUE INDEX "project_organization_repository_pair_idx" ON "project"
    ("organization_id", "repository_provider_domain", "repository_id")
    WHERE "repository_provider_domain" IS NOT NULL AND "repository_id" IS NOT NULL;

-- CreateIndex
CREATE INDEX "artifact_project_id_idx" ON "artifact"("project_id");

-- AddForeignKey
ALTER TABLE "project" ADD CONSTRAINT "project_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "project" ADD CONSTRAINT "project_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_organization_id_project_id_fkey" FOREIGN KEY ("organization_id", "project_id") REFERENCES "project"("organization_id", "id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Deleting a project clears only the artifact's project link before the composite
-- foreign key is checked. Prisma cannot express a column-specific referential action,
-- so the schema uses ON DELETE RESTRICT and this trigger preserves organization_id.
CREATE OR REPLACE FUNCTION factrove_clear_project_links() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE artifact
  SET project_id = NULL
  WHERE organization_id = OLD.organization_id
    AND project_id = OLD.id;
  RETURN OLD;
END;
$$;

CREATE TRIGGER factrove_clear_project_links
BEFORE DELETE ON project
FOR EACH ROW EXECUTE FUNCTION factrove_clear_project_links();

-- An artifact and its linked project must belong to the same organization. Moving an
-- artifact between organizations clears the project link atomically; linking a project
-- from another organization is rejected by PostgreSQL even when the application check
-- is bypassed.
CREATE OR REPLACE FUNCTION factrove_artifact_project_organization_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  project_organization text;
BEGIN
  IF NEW.project_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT organization_id INTO project_organization FROM project WHERE id = NEW.project_id;
  IF project_organization IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
    AND NEW.project_id IS NOT DISTINCT FROM OLD.project_id
    AND NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
    NEW.project_id := NULL;
    RETURN NEW;
  END IF;
  IF project_organization <> NEW.organization_id THEN
    RAISE EXCEPTION 'artifact % cannot link project % from another organization', NEW.id, NEW.project_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER factrove_artifact_project_organization_guard
BEFORE INSERT OR UPDATE OF project_id, organization_id ON artifact
FOR EACH ROW EXECUTE FUNCTION factrove_artifact_project_organization_guard();

-- A project cannot move to another organization while artifacts still link to it.
CREATE OR REPLACE FUNCTION factrove_project_organization_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id AND EXISTS (
    SELECT 1 FROM artifact WHERE project_id = NEW.id AND organization_id <> NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'project % cannot move to another organization while artifacts link to it', NEW.id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER factrove_project_organization_guard
BEFORE UPDATE OF organization_id ON project
FOR EACH ROW EXECUTE FUNCTION factrove_project_organization_guard();

-- Invitation timestamps are timezone-less TIMESTAMP values written by the old
-- application with the database session's local CURRENT_TIMESTAMP. This release
-- interprets them as UTC, and the historical zone is not recorded per row. Expire
-- pending invitations that existed before this cutover so their lifetime cannot be
-- extended by an unknown offset, and clear legacy cooldown timestamps so resends
-- start from UTC immediately.
UPDATE invitation
SET status = 'expired',
    "tokenHash" = NULL,
    "lastSentAt" = NULL
WHERE status = 'pending';

UPDATE invitation
SET "lastSentAt" = NULL
WHERE status <> 'pending'
  AND "lastSentAt" IS NOT NULL;
