-- Sole statement so the ledger stays writable while the index builds. Serves a kind's spend this period.
CREATE INDEX CONCURRENTLY "model_credit_entries_organizationId_kind_createdAt_idx"
 ON "model_credit_entries" ("organizationId", "kind", "createdAt");
