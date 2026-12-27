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
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE SET NULL ON UPDATE CASCADE;
