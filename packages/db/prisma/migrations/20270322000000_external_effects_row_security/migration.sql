-- Row-level security for external effects. Every query reaches them in its own Space's tenant
-- context or as system; billing no longer sums them across an organization's Spaces.
ALTER TABLE "external_effects" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "external_effects_tenant" ON "external_effects"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "external_effects_system" ON "external_effects" USING ((SELECT app_rls_bypass()));
