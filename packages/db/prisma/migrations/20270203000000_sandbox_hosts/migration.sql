-- Additive: sandbox hosts computers can be pinned to, governed egress grants, and the cluster
-- event log. The previous release never reads these tables or the new computer columns, and
-- computers it creates leave them null.
CREATE TABLE "sandbox_hosts" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "supervisorUrl" TEXT NOT NULL,
  "tokenCipher" TEXT NOT NULL,
  "labels" JSONB NOT NULL DEFAULT '{}',
  "status" TEXT NOT NULL DEFAULT 'unknown',
  "statusAt" TIMESTAMP(3),
  "lastError" TEXT,
  "bootId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "sandbox_hosts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "sandbox_hosts_name_key" ON "sandbox_hosts"("name");

ALTER TABLE "computers"
  ADD COLUMN "hostId" TEXT,
  ADD COLUMN "egressIp" TEXT,
  ADD COLUMN "egressIpAt" TIMESTAMP(3);
CREATE INDEX "computers_hostId_idx" ON "computers"("hostId");
ALTER TABLE "computers" ADD CONSTRAINT "computers_hostId_fkey"
  FOREIGN KEY ("hostId") REFERENCES "sandbox_hosts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "computer_egress_grants" (
  "id" TEXT NOT NULL,
  "computerId" TEXT NOT NULL,
  "destinations" JSONB NOT NULL,
  "dns" BOOLEAN NOT NULL DEFAULT false,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),
  "source" TEXT NOT NULL,
  "effectId" TEXT,
  "runId" TEXT,
  "actor" TEXT,
  "reason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "computer_egress_grants_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "computer_egress_grants_effectId_key" ON "computer_egress_grants"("effectId");
CREATE INDEX "computer_egress_grants_computerId_revokedAt_expiresAt_idx"
  ON "computer_egress_grants"("computerId", "revokedAt", "expiresAt");
CREATE INDEX "computer_egress_grants_runId_idx" ON "computer_egress_grants"("runId");
ALTER TABLE "computer_egress_grants" ADD CONSTRAINT "computer_egress_grants_computerId_fkey"
  FOREIGN KEY ("computerId") REFERENCES "computers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "cluster_events" (
  "seq" BIGSERIAL NOT NULL,
  "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "action" TEXT NOT NULL,
  "hostName" TEXT,
  "botId" TEXT,
  "computerId" TEXT,
  "egressIp" TEXT,
  "destinations" JSONB,
  "actor" TEXT,
  "runId" TEXT,
  "facts" JSONB NOT NULL DEFAULT '{}',
  CONSTRAINT "cluster_events_pkey" PRIMARY KEY ("seq")
);
CREATE INDEX "cluster_events_computerId_seq_idx" ON "cluster_events"("computerId", "seq");
CREATE INDEX "cluster_events_botId_seq_idx" ON "cluster_events"("botId", "seq");

-- Operators' tables: written and read as system only.
ALTER TABLE "sandbox_hosts" ENABLE ROW LEVEL SECURITY;
CREATE POLICY sandbox_hosts_system ON "sandbox_hosts"
  USING ((SELECT app_rls_bypass()));
ALTER TABLE "computer_egress_grants" ENABLE ROW LEVEL SECURITY;
CREATE POLICY computer_egress_grants_system ON "computer_egress_grants"
  USING ((SELECT app_rls_bypass()));
ALTER TABLE "cluster_events" ENABLE ROW LEVEL SECURITY;
CREATE POLICY cluster_events_system ON "cluster_events"
  USING ((SELECT app_rls_bypass()));
-- The log is append-only: rows are never rewritten or removed, whatever the role's grants.
CREATE FUNCTION cluster_events_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'cluster_events is append-only';
END $$;
CREATE TRIGGER cluster_events_no_change BEFORE UPDATE OR DELETE ON "cluster_events"
  FOR EACH ROW EXECUTE FUNCTION cluster_events_append_only();
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    REVOKE UPDATE, DELETE ON TABLE "cluster_events" FROM rakazo_app;
  END IF;
END $$;

-- Followers of the log LISTEN here instead of polling; the payload is only the new seq.
CREATE FUNCTION cluster_events_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('cluster_events', NEW."seq"::text);
  RETURN NULL;
END $$;
CREATE TRIGGER cluster_events_notify AFTER INSERT ON "cluster_events"
  FOR EACH ROW EXECUTE FUNCTION cluster_events_notify();
