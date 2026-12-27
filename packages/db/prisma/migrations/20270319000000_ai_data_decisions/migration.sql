BEGIN;
ALTER TABLE space_members ADD COLUMN "aiConsentReset" INTEGER NOT NULL DEFAULT 0;
CREATE TYPE "AiDataChoice" AS ENUM ('ALLOWED', 'DECLINED', 'UNANSWERED');
CREATE TABLE ai_data_decisions (
  "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "spaceId" TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "recipientKey" TEXT NOT NULL,
  version TEXT NOT NULL,
  decision "AiDataChoice" NOT NULL,
  revision INTEGER NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY ("spaceId", "userId") REFERENCES space_members("spaceId", "userId") ON DELETE CASCADE ON UPDATE CASCADE,
  PRIMARY KEY ("userId", "spaceId", "recipientKey")
);

-- Take the snapshot only after blocking legacy writes. Prefer the current disclosure,
-- then a refusal. Never use timestamps to infer permission.
LOCK TABLE ai_data_consents, ai_data_declines IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO ai_data_decisions
SELECT DISTINCT ON ("userId", "spaceId", "recipientKey")
  "userId", "spaceId", "recipientKey", version, choice, 1, changed
FROM (
  SELECT "userId", "spaceId", "recipientKey", version, 'ALLOWED'::"AiDataChoice" AS choice, "grantedAt" AS changed FROM ai_data_consents
  UNION ALL
  SELECT "userId", "spaceId", "recipientKey", version, 'DECLINED'::"AiDataChoice", "declinedAt" FROM ai_data_declines
) history
ORDER BY "userId", "spaceId", "recipientKey", (version = '2026-11-12') DESC, (choice = 'DECLINED') DESC;

ALTER TABLE ai_data_decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_data_decisions_tenant ON ai_data_decisions
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), ''));
CREATE POLICY ai_data_decisions_system ON ai_data_decisions USING ((SELECT app_rls_bypass()));

-- Keep only the winning row visible to servers still reading the old tables.
DELETE FROM ai_data_consents c USING ai_data_decisions d
WHERE (c."userId", c."spaceId", c."recipientKey") = (d."userId", d."spaceId", d."recipientKey")
  AND d.decision = 'DECLINED';
DELETE FROM ai_data_declines c USING ai_data_decisions d
WHERE (c."userId", c."spaceId", c."recipientKey") = (d."userId", d."spaceId", d."recipientKey")
  AND d.decision = 'ALLOWED';

-- Temporary projections for the previous release. Nested trigger calls are
-- projections or cascading parent deletes, never new user decisions.
CREATE FUNCTION project_ai_decision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM ai_data_consents WHERE ("userId","spaceId","recipientKey") =
    (NEW."userId",NEW."spaceId",NEW."recipientKey") AND NEW.decision <> 'ALLOWED';
  DELETE FROM ai_data_declines WHERE ("userId","spaceId","recipientKey") =
    (NEW."userId",NEW."spaceId",NEW."recipientKey") AND NEW.decision <> 'DECLINED';
  IF pg_trigger_depth() = 1 THEN
    IF NEW.decision = 'ALLOWED' THEN
      INSERT INTO ai_data_consents VALUES (NEW."userId",NEW."spaceId",NEW."recipientKey",NEW.version,NEW."updatedAt")
      ON CONFLICT ("userId","spaceId","recipientKey") DO UPDATE SET version = EXCLUDED.version, "grantedAt" = EXCLUDED."grantedAt";
    ELSIF NEW.decision = 'DECLINED' THEN
      INSERT INTO ai_data_declines VALUES (NEW."userId",NEW."spaceId",NEW."recipientKey",NEW.version,NEW."updatedAt")
      ON CONFLICT ("userId","spaceId","recipientKey") DO UPDATE SET version = EXCLUDED.version, "declinedAt" = EXCLUDED."declinedAt";
    END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER project_ai_decision AFTER INSERT OR UPDATE ON ai_data_decisions
  FOR EACH ROW EXECUTE FUNCTION project_ai_decision();

-- Space transfers import only canonical decisions with replication role replica.
ALTER TABLE ai_data_decisions ENABLE ALWAYS TRIGGER project_ai_decision;

-- Take the same membership lock as upgraded writers before touching legacy rows.
-- Only withdrawal directly deletes grants. A statement trigger cannot distinguish
-- one key from all keys, so even a zero-row withdrawal expires pending prompts.
CREATE FUNCTION lock_legacy_ai_member() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  space_id TEXT := NULLIF(current_setting('app.space_id', true), '');
  user_id TEXT := NULLIF(current_setting('app.user_id', true), '');
BEGIN
  IF TG_TABLE_NAME = 'ai_data_consents' AND TG_OP = 'DELETE' THEN
    UPDATE space_members SET "aiConsentReset" = "aiConsentReset" + 1
      WHERE "spaceId" = space_id AND "userId" = user_id;
  ELSE
    PERFORM 1 FROM space_members WHERE "spaceId" = space_id AND "userId" = user_id FOR NO KEY UPDATE;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER lock_ai_grant BEFORE INSERT OR UPDATE OR DELETE ON ai_data_consents
  FOR EACH STATEMENT WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION lock_legacy_ai_member();
CREATE TRIGGER lock_ai_decline BEFORE INSERT OR UPDATE OR DELETE ON ai_data_declines
  FOR EACH STATEMENT WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION lock_legacy_ai_member();

CREATE FUNCTION import_ai_decision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  item record;
  next_revision INTEGER;
  resets INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN item := OLD; ELSE item := NEW; END IF;
  SELECT "aiConsentReset" INTO resets FROM space_members WHERE "spaceId" = item."spaceId" AND "userId" = item."userId" FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Old servers supply no prompt revision. After withdrawal or decline, only a
  -- fresh approval through the new server may restore permission. Abort the
  -- entire old transaction (including its preceding delete) on ambiguity.
  IF TG_OP <> 'DELETE' AND TG_ARGV[0] = 'ALLOWED' AND (resets > 0 OR EXISTS (
    SELECT FROM ai_data_decisions
    WHERE ("userId","spaceId","recipientKey") = (item."userId",item."spaceId",item."recipientKey")
      AND decision <> 'ALLOWED'
  )) THEN
    RAISE EXCEPTION 'AI data sharing changed. Review it again.';
  END IF;
  SELECT COALESCE(MAX(revision), 0) + 1 INTO next_revision FROM ai_data_decisions
    WHERE "userId" = item."userId" AND "spaceId" = item."spaceId";
  INSERT INTO ai_data_decisions ("userId","spaceId","recipientKey",version,decision,revision)
    VALUES (item."userId",item."spaceId",item."recipientKey",item.version,
      CASE WHEN TG_OP = 'DELETE' THEN 'UNANSWERED'::"AiDataChoice" ELSE TG_ARGV[0]::"AiDataChoice" END, next_revision)
    ON CONFLICT ("userId","spaceId","recipientKey") DO UPDATE SET
      version = EXCLUDED.version, decision = EXCLUDED.decision, revision = EXCLUDED.revision, "updatedAt" = CURRENT_TIMESTAMP;
  RETURN NULL;
END $$;
CREATE TRIGGER import_ai_grant AFTER INSERT OR UPDATE OR DELETE ON ai_data_consents
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION import_ai_decision('ALLOWED');
CREATE TRIGGER import_ai_decline AFTER INSERT OR UPDATE OR DELETE ON ai_data_declines
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION import_ai_decision('DECLINED');
COMMIT;
