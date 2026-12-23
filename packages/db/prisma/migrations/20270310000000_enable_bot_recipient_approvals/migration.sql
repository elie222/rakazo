ALTER TABLE "user" ALTER COLUMN "botEmailOwnerApprovals" SET DEFAULT true;
UPDATE "user" SET "botEmailOwnerApprovals" = true WHERE "botEmailOwnerApprovals" = false;
