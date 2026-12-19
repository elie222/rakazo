-- Sole statement so the index builds outside an implicit transaction, without blocking requests.
CREATE INDEX CONCURRENTLY "page_revision_requests_commentIds_idx" ON "page_revision_requests" USING GIN ("commentIds");
