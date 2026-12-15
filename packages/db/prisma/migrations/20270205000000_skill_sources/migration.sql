ALTER TABLE "user" ADD COLUMN "skillStores" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

CREATE TABLE "instance_skills" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL UNIQUE,
    "description" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE "instance_skills" ENABLE ROW LEVEL SECURITY;
CREATE POLICY instance_skills_read ON "instance_skills" FOR SELECT
    USING (NULLIF(current_setting('app.user_id', true), '') IS NOT NULL);
CREATE POLICY instance_skills_system ON "instance_skills" USING ((SELECT app_rls_bypass()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, DELETE ON "instance_skills" TO rakazo_app;
  END IF;
END $$;
