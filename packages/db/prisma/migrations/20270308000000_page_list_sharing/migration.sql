ALTER TABLE "pages" ADD COLUMN "spaceAccess" TEXT, ADD COLUMN "spaceFirstVersion" INTEGER;
ALTER TABLE "page_grants" ADD COLUMN "access" TEXT NOT NULL DEFAULT 'view';
