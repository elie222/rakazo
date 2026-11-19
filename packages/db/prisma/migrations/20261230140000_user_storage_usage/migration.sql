-- Adding a column is safe for the previous release; the indexes serve the per-person storage sum.
ALTER TABLE "computers" ADD COLUMN "homeStorageBytes" BIGINT;

CREATE INDEX CONCURRENTLY "artifacts_userId_idx" ON "artifacts"("userId");
CREATE INDEX CONCURRENTLY "computers_userId_idx" ON "computers"("userId");
