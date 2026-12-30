ALTER TABLE "spaces" ADD COLUMN "computerBrowser" TEXT;
ALTER TABLE "computers" ADD COLUMN "hasOptionalBrowser" BOOLEAN NOT NULL DEFAULT false;
