-- Longest lifetime, in seconds, for an organization's API keys. Null is no limit.
-- The values are 30, 90, and 365 days.
ALTER TABLE "organization" ADD COLUMN "apiKeyMaxExpiresIn" INTEGER;
ALTER TABLE "organization" ADD CONSTRAINT "organization_api_key_max_expires_in_check" CHECK ("apiKeyMaxExpiresIn" IN (2592000, 7776000, 31536000));
