CREATE TABLE "agent_skill_edits" (
  "id" TEXT NOT NULL,
  "skillId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "path" TEXT,
  "before" TEXT,
  "after" TEXT,
  "botId" TEXT,
  "userId" TEXT,
  "undone" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "agent_skill_edits_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "agent_skill_edits_skillId_fkey" FOREIGN KEY ("skillId")
    REFERENCES "agent_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "agent_skill_edits_skillId_revision_key" ON "agent_skill_edits"("skillId", "revision");

-- An edit is reachable exactly where its skill is: the skill's own policies apply in the lookup.
ALTER TABLE "agent_skill_edits" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "agent_skill_edits_tenant" ON "agent_skill_edits"
  USING (EXISTS (SELECT 1 FROM "agent_skills" s WHERE s."id" = "skillId"));
CREATE POLICY "agent_skill_edits_system" ON "agent_skill_edits"
  USING ((SELECT app_rls_bypass()));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "agent_skill_edits" TO rakazo_app;
  END IF;
END $$;
