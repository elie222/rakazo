-- Additive schema for the Hybrid development workspace.
ALTER TABLE "space_policies"
    ADD COLUMN "allowDevWorkspaces" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "threads" ADD COLUMN "devTaskBotId" TEXT;
ALTER TABLE "threads" ADD CONSTRAINT "threads_devTaskBotId_fkey" FOREIGN KEY ("devTaskBotId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
ALTER TABLE "threads" DROP CONSTRAINT "threads_owner_chk";
ALTER TABLE "threads" ADD CONSTRAINT "threads_owner_chk" CHECK (
    num_nonnulls("botId", "groupId", "externalConversationId", "helperBotId", "memberBotId", "devTaskBotId") = 1
) NOT VALID;

CREATE TABLE "dev_projects" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "repositoryKey" TEXT NOT NULL,
    "repositoryPath" TEXT NOT NULL,
    "defaultBaseRef" TEXT NOT NULL DEFAULT 'HEAD',
    "defaultBaseCommit" TEXT NOT NULL,
    "checkCommands" JSONB NOT NULL DEFAULT '[]',
    "preferences" JSONB NOT NULL DEFAULT '[]',
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dev_projects_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "dev_tasks" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'planning',
    "executorKind" TEXT NOT NULL DEFAULT 'native',
    "baseRef" TEXT NOT NULL,
    "baseCommit" TEXT NOT NULL,
    "workspacePath" TEXT,
    "workspaceGeneration" INTEGER NOT NULL DEFAULT 1,
    "version" INTEGER NOT NULL DEFAULT 1,
    "activePlanVersion" INTEGER NOT NULL DEFAULT 0,
    "approvedPlanVersion" INTEGER,
    "approvedWorkspaceGeneration" INTEGER,
    "activeCandidateId" TEXT,
    "modelProvider" TEXT,
    "modelId" TEXT,
    "thinkingLevel" TEXT,
    "pinnedSkills" JSONB NOT NULL DEFAULT '[]',
    "taskPreferences" JSONB NOT NULL DEFAULT '[]',
    "activeOperationKey" TEXT,
    "lastReconciledAt" TIMESTAMP(3),
    "interruptionReason" TEXT,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "dev_tasks_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "dev_plan_revisions" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "workspaceGeneration" INTEGER NOT NULL,
    "baseCommit" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "planSteps" JSONB NOT NULL DEFAULT '[]',
    "writeScope" JSONB NOT NULL DEFAULT '[]',
    "namedChecks" JSONB NOT NULL DEFAULT '[]',
    "status" TEXT NOT NULL DEFAULT 'draft',
    "createdByActor" TEXT NOT NULL DEFAULT 'user',
    "approvedByUserId" TEXT,
    "approvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dev_plan_revisions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "dev_plan_grants" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "actorUserId" TEXT NOT NULL,
    "planRevisionId" TEXT NOT NULL,
    "planVersion" INTEGER NOT NULL,
    "workspaceGeneration" INTEGER NOT NULL,
    "operation" TEXT NOT NULL,
    "operationKey" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'granted',
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "consumedAt" TIMESTAMP(3),
    "invalidatedAt" TIMESTAMP(3),
    "invalidationReason" TEXT,

    CONSTRAINT "dev_plan_grants_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "dev_task_candidates" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "workspaceGeneration" INTEGER NOT NULL,
    "planVersion" INTEGER NOT NULL,
    "baseCommit" TEXT NOT NULL,
    "treeDigest" TEXT NOT NULL,
    "patchText" TEXT NOT NULL,
    "changedFiles" JSONB NOT NULL DEFAULT '[]',
    "summary" TEXT,
    "operationKey" TEXT,
    "artifactId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dev_task_candidates_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "dev_task_feedback" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "authorUserId" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "lineStart" INTEGER NOT NULL,
    "lineEnd" INTEGER NOT NULL,
    "selectedText" TEXT NOT NULL,
    "comment" TEXT NOT NULL,
    "threadMessageId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dev_task_feedback_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "dev_task_checks" (
    "id" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "ownerUserId" TEXT NOT NULL,
    "candidateId" TEXT NOT NULL,
    "workspaceGeneration" INTEGER NOT NULL,
    "checkName" TEXT NOT NULL,
    "commandSummary" TEXT NOT NULL,
    "operationKey" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "exitCode" INTEGER,
    "output" TEXT NOT NULL DEFAULT '',
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dev_task_checks_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "dev_projects_spaceId_repositoryKey_key" ON "dev_projects"("spaceId", "repositoryKey");
CREATE INDEX "dev_projects_spaceId_archivedAt_updatedAt_idx" ON "dev_projects"("spaceId", "archivedAt", "updatedAt");

CREATE UNIQUE INDEX "dev_tasks_threadId_key" ON "dev_tasks"("threadId");
CREATE INDEX "dev_tasks_spaceId_projectId_updatedAt_idx" ON "dev_tasks"("spaceId", "projectId", "updatedAt");
CREATE INDEX "dev_tasks_spaceId_ownerUserId_updatedAt_idx" ON "dev_tasks"("spaceId", "ownerUserId", "updatedAt");
CREATE INDEX "dev_tasks_spaceId_botId_idx" ON "dev_tasks"("spaceId", "botId");

CREATE UNIQUE INDEX "dev_plan_revisions_taskId_version_key" ON "dev_plan_revisions"("taskId", "version");
CREATE INDEX "dev_plan_revisions_spaceId_taskId_version_idx" ON "dev_plan_revisions"("spaceId", "taskId", "version");

CREATE UNIQUE INDEX "dev_plan_grants_taskId_operationKey_key" ON "dev_plan_grants"("taskId", "operationKey");
CREATE INDEX "dev_plan_grants_spaceId_taskId_status_idx" ON "dev_plan_grants"("spaceId", "taskId", "status");

CREATE UNIQUE INDEX "dev_task_candidates_taskId_sequence_key" ON "dev_task_candidates"("taskId", "sequence");
CREATE UNIQUE INDEX "dev_task_candidates_taskId_operationKey_key" ON "dev_task_candidates"("taskId", "operationKey");
CREATE INDEX "dev_task_candidates_spaceId_taskId_sequence_idx" ON "dev_task_candidates"("spaceId", "taskId", "sequence");

CREATE INDEX "dev_task_feedback_spaceId_taskId_candidateId_idx" ON "dev_task_feedback"("spaceId", "taskId", "candidateId");

CREATE UNIQUE INDEX "dev_task_checks_taskId_operationKey_key" ON "dev_task_checks"("taskId", "operationKey");
CREATE INDEX "dev_task_checks_spaceId_taskId_candidateId_createdAt_idx" ON "dev_task_checks"("spaceId", "taskId", "candidateId", "createdAt");

ALTER TABLE "dev_projects" ADD CONSTRAINT "dev_projects_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dev_projects" ADD CONSTRAINT "dev_projects_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "dev_tasks" ADD CONSTRAINT "dev_tasks_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dev_tasks" ADD CONSTRAINT "dev_tasks_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "dev_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dev_tasks" ADD CONSTRAINT "dev_tasks_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dev_tasks" ADD CONSTRAINT "dev_tasks_botId_fkey" FOREIGN KEY ("botId") REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dev_tasks" ADD CONSTRAINT "dev_tasks_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "threads"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "dev_plan_revisions" ADD CONSTRAINT "dev_plan_revisions_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "dev_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dev_plan_grants" ADD CONSTRAINT "dev_plan_grants_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "dev_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dev_plan_grants" ADD CONSTRAINT "dev_plan_grants_planRevisionId_fkey" FOREIGN KEY ("planRevisionId") REFERENCES "dev_plan_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dev_task_candidates" ADD CONSTRAINT "dev_task_candidates_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "dev_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dev_task_feedback" ADD CONSTRAINT "dev_task_feedback_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "dev_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dev_task_feedback" ADD CONSTRAINT "dev_task_feedback_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "dev_task_candidates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dev_task_checks" ADD CONSTRAINT "dev_task_checks_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "dev_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "dev_task_checks" ADD CONSTRAINT "dev_task_checks_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "dev_task_candidates"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "dev_projects" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "dev_tasks" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "dev_plan_revisions" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "dev_plan_grants" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "dev_task_candidates" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "dev_task_feedback" TO rakazo_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "dev_task_checks" TO rakazo_app;
  END IF;
END $$;

ALTER TABLE "dev_projects" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "dev_projects_tenant" ON "dev_projects"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY "dev_projects_system" ON "dev_projects"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "dev_tasks" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "dev_tasks_tenant" ON "dev_tasks"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND "ownerUserId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "dev_tasks_system" ON "dev_tasks"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "dev_plan_revisions" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "dev_plan_revisions_tenant" ON "dev_plan_revisions"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND "ownerUserId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "dev_plan_revisions_system" ON "dev_plan_revisions"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "dev_plan_grants" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "dev_plan_grants_tenant" ON "dev_plan_grants"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND "ownerUserId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "dev_plan_grants_system" ON "dev_plan_grants"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "dev_task_candidates" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "dev_task_candidates_tenant" ON "dev_task_candidates"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND "ownerUserId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "dev_task_candidates_system" ON "dev_task_candidates"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "dev_task_feedback" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "dev_task_feedback_tenant" ON "dev_task_feedback"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND "ownerUserId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "dev_task_feedback_system" ON "dev_task_feedback"
    USING ((SELECT app_rls_bypass()));

ALTER TABLE "dev_task_checks" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "dev_task_checks_tenant" ON "dev_task_checks"
    USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND "ownerUserId" = NULLIF(current_setting('app.user_id', true), ''));
CREATE POLICY "dev_task_checks_system" ON "dev_task_checks"
    USING ((SELECT app_rls_bypass()));
