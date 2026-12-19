ALTER TABLE "page_revision_requests" ADD COLUMN "commentIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
