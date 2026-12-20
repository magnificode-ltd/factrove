-- A delete claims the row before it removes the stored object. The claim is
-- cleared if that delete stops early. Transfers leave a claimed row where it is.

ALTER TABLE "artifact" ADD COLUMN "deletion_claim" TEXT;
