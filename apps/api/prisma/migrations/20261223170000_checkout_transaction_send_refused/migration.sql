-- AlterTable
ALTER TABLE "billing_checkout_intent" ADD COLUMN "transaction_send_refused" BOOLEAN NOT NULL DEFAULT false;
