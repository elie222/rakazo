CREATE TABLE "content_revisions" (
    "id" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "path" TEXT,
    "revision" INTEGER NOT NULL,
    "content" TEXT,
    "afterContent" TEXT,
    "spaceId" TEXT,
    "organizationId" TEXT,
    "userId" TEXT,
    "memberUserId" TEXT,
    "authorUserId" TEXT,
    "authorBotId" TEXT,
    "authorBotName" TEXT,
    "reason" TEXT,
    "undone" BOOLEAN NOT NULL DEFAULT false,
    "sourceRunId" TEXT,
    "sourceThreadId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "content_revisions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "content_revisions_targetKind_targetId_revision_key" ON "content_revisions"("targetKind", "targetId", "revision");
CREATE INDEX "content_revisions_targetKind_targetId_createdAt_idx" ON "content_revisions"("targetKind", "targetId", "createdAt" DESC);
CREATE INDEX "content_revisions_spaceId_idx" ON "content_revisions"("spaceId");
CREATE INDEX "content_revisions_organizationId_idx" ON "content_revisions"("organizationId");
CREATE INDEX "content_revisions_userId_idx" ON "content_revisions"("userId");

ALTER TABLE "content_revisions" ADD CONSTRAINT "content_revisions_spaceId_fkey"
    FOREIGN KEY ("spaceId") REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "content_revisions" ADD CONSTRAINT "content_revisions_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "content_revisions" ENABLE ROW LEVEL SECURITY;

CREATE POLICY "content_revisions_tenant" ON "content_revisions"
    USING (
        "organizationId" IS NULL AND (
            (
                "memberUserId" IS NOT NULL
                AND "spaceId" = NULLIF(current_setting('app.space_id', true), '')
                AND "memberUserId" = NULLIF(current_setting('app.user_id', true), '')
            )
            OR (
                "memberUserId" IS NULL AND (
                    "spaceId" = NULLIF(current_setting('app.space_id', true), '')
                    OR ("targetKind" = 'skill' AND "userId" = NULLIF(current_setting('app.user_id', true), ''))
                )
            )
        )
    );

CREATE POLICY "content_revisions_organization_read" ON "content_revisions" FOR SELECT
    USING ("organizationId" IS NOT NULL AND app_organization_item("organizationId"));

CREATE POLICY "content_revisions_organization_manage" ON "content_revisions"
    USING ("organizationId" IS NOT NULL AND app_manage_organization_item("organizationId"));

CREATE POLICY "content_revisions_system" ON "content_revisions"
    USING ((SELECT app_rls_bypass()));

-- Clean up polymorphic revisions automatically whenever a parent bot or skill is deleted
-- (including deletes from a previous release during rolling deploys).
CREATE FUNCTION delete_content_revisions_for_target() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
    BEGIN
        DELETE FROM public."content_revisions"
        WHERE "targetKind" = TG_ARGV[0] AND "targetId" = OLD."id";
        RETURN OLD;
    END;
    $$;
REVOKE EXECUTE ON FUNCTION delete_content_revisions_for_target() FROM PUBLIC;

CREATE TRIGGER "bots_delete_content_revisions"
    AFTER DELETE ON "bots"
    FOR EACH ROW
    EXECUTE FUNCTION delete_content_revisions_for_target('bot_instructions');

CREATE TRIGGER "agent_skills_delete_content_revisions"
    AFTER DELETE ON "agent_skills"
    FOR EACH ROW
    EXECUTE FUNCTION delete_content_revisions_for_target('skill');

-- Backfill existing bot instruction history without losing any entries or changing IDs.
INSERT INTO "content_revisions" (
    "id",
    "targetKind",
    "targetId",
    "path",
    "revision",
    "content",
    "spaceId",
    "userId",
    "reason",
    "undone",
    "createdAt"
)
SELECT
    entry.val->>'id',
    'bot_instructions',
    b."id",
    NULL,
    jsonb_array_length(b."instructionHistory") - entry.pos::integer + 1,
    entry.val->>'instructions',
    b."spaceId",
    b."userId",
    entry.val->>'reason',
    false,
    COALESCE(
        CASE
            WHEN (entry.val->>'createdAt') ~ '^\d{4}-\d{2}-\d{2}T'
            THEN ((entry.val->>'createdAt')::timestamptz AT TIME ZONE 'UTC')::timestamp(3)
            ELSE NULL
        END,
        b."updatedAt"
    )
FROM "bots" b,
    jsonb_array_elements(b."instructionHistory") WITH ORDINALITY AS entry(val, pos)
WHERE jsonb_typeof(b."instructionHistory") = 'array'
    AND jsonb_array_length(b."instructionHistory") > 0
    AND entry.val ? 'id'
    AND entry.val ? 'instructions'
ON CONFLICT ("id") DO NOTHING;
