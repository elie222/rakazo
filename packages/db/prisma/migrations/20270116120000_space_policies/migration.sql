CREATE TABLE "space_policies" (
    "spaceId" TEXT NOT NULL PRIMARY KEY REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "modelProvider" TEXT,
    "modelId" TEXT,
    "membersCreateBots" BOOLEAN NOT NULL DEFAULT true,
    "restrictTools" BOOLEAN NOT NULL DEFAULT false,
    "allowedTools" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL
);

ALTER TABLE "space_policies" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "space_policies_tenant" ON "space_policies"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "space_policies_system" ON "space_policies"
    USING ((SELECT app_rls_bypass()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "space_policies" TO rakazo_app;
  END IF;
END $$;
