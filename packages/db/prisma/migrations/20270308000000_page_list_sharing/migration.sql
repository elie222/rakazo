ALTER TABLE "pages" ADD COLUMN "spaceAccess" TEXT, ADD COLUMN "spaceFirstVersion" INTEGER;
ALTER TABLE "page_grants" ADD COLUMN "canEdit" BOOLEAN NOT NULL DEFAULT false;
