CREATE TABLE "billing_portal_audit_progress" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "provider_customer_id" TEXT NOT NULL,
  "cursor" JSONB NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "billing_portal_audit_progress_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "billing_portal_audit_progress_organization_id_provider_provider_customer_id_key"
  ON "billing_portal_audit_progress"("organization_id", "provider", "provider_customer_id");

ALTER TABLE "billing_portal_audit_progress"
  ADD CONSTRAINT "billing_portal_audit_progress_organization_id_fkey"
  FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
