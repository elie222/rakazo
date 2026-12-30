BEGIN;
-- Fail rather than backfill only the rows visible to a tenant-scoped role.
SET LOCAL row_security = off;
LOCK TABLE routines IN SHARE ROW EXCLUSIVE MODE;

-- The previous release reads these four sources from columns even when the
-- subscription copy is stale. Keep the other entries (including app config) intact.
CREATE FUNCTION routine_legacy_subscriptions(r routines) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_agg(entry ORDER BY position), '[]'::jsonb)
  FROM (
    SELECT n AS position, spec || COALESCE(r."eventFilters"->(spec->>'kind'), '{}') AS entry
    FROM (VALUES
      (1, r."webhookEnabled", '{"kind":"webhook"}'::jsonb),
      (2, r."githubEnabled", '{"kind":"git"}'::jsonb),
      (3, r."emailSenders" IS NOT NULL, jsonb_build_object('kind','email','senders',r."emailSenders")),
      (4, r."messageProvider" IS NOT NULL, jsonb_build_object('kind','chat','provider',r."messageProvider"))
    ) AS sources(n, enabled, spec) WHERE enabled
    UNION ALL
    SELECT ord + 4, sub FROM jsonb_array_elements(r.subscriptions) WITH ORDINALITY AS s(sub, ord)
    WHERE COALESCE(sub->>'kind','') NOT IN ('webhook','git','email','chat')
  ) merged
$$;

DO $$
BEGIN
  IF EXISTS (SELECT FROM routines r WHERE jsonb_typeof(r."eventFilters") <> 'object'
    OR jsonb_array_length(routine_legacy_subscriptions(r)) > 20
    OR r."emailSenders" NOT IN ('owner','domain')
    OR r."messageProvider" !~ '^[a-zA-Z0-9._-]{1,50}$'
    OR EXISTS (SELECT FROM jsonb_array_elements(r.subscriptions) s
      WHERE s->>'kind' IN ('event','app')
      GROUP BY s->>'kind', s->>'topic', s->>'provider', s->>'app', s->>'event',
        s->>'accountId', COALESCE(s->'config','{}') HAVING count(*) > 1)
    OR EXISTS (SELECT FROM jsonb_each(r."eventFilters") f WHERE
      f.key NOT IN ('webhook','git','email','chat','watch') OR jsonb_typeof(f.value) <> 'object'
      OR f.value - 'where' - 'contains' <> '{}'::jsonb OR f.value = '{}'::jsonb)
    OR EXISTS (SELECT FROM jsonb_array_elements(r.subscriptions) s
      WHERE COALESCE(s->>'kind','') NOT IN ('webhook','git','email','chat','event','app')))
  THEN RAISE EXCEPTION 'Repair invalid routine triggers before migration'; END IF;
END $$;

UPDATE routines r SET subscriptions = routine_legacy_subscriptions(r),
  watch = CASE WHEN jsonb_typeof(watch) = 'object' AND "eventFilters" ? 'watch'
    THEN watch || jsonb_build_object('filter',"eventFilters"->'watch') ELSE watch END
WHERE subscriptions IS DISTINCT FROM routine_legacy_subscriptions(r)
   OR (watch IS NOT NULL AND "eventFilters" ? 'watch');

-- Until the deferred migration, old writers send both representations, except
-- that watch conditions live only in eventFilters. Run before projection.
CREATE FUNCTION routine_previous_write() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- New inserts supply only subscriptions and the watch, leaving all legacy defaults.
  IF TG_OP = 'INSERT' AND NEW."eventFilters" = '{}' AND NOT NEW."webhookEnabled"
    AND NOT NEW."githubEnabled" AND NEW."emailSenders" IS NULL AND NEW."messageProvider" IS NULL
  THEN RETURN NEW; END IF;
  NEW.subscriptions := routine_legacy_subscriptions(NEW);
  IF jsonb_typeof(NEW.watch) = 'object' THEN
    NEW.watch := NEW.watch - 'filter';
    IF NEW."eventFilters" ? 'watch' THEN
      NEW.watch := NEW.watch || jsonb_build_object('filter', NEW."eventFilters"->'watch');
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER routine_compat_input BEFORE INSERT OR UPDATE OF
  "eventFilters", "webhookEnabled", "githubEnabled", "messageProvider", "emailSenders"
  ON routines FOR EACH ROW EXECUTE FUNCTION routine_previous_write();

CREATE FUNCTION routine_project_subscriptions() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sub jsonb; k text; conditions jsonb;
BEGIN
  -- Older clients can retime a watch without rewriting its conditions.
  IF TG_OP = 'UPDATE' AND jsonb_typeof(NEW.watch) = 'object' AND NOT (NEW.watch ? 'filter')
    AND NEW."eventFilters" ? 'watch' THEN
    NEW.watch := NEW.watch || jsonb_build_object('filter', NEW."eventFilters"->'watch');
  END IF;
  NEW."webhookEnabled" := false;
  NEW."githubEnabled" := false;
  NEW."emailSenders" := NULL;
  NEW."messageProvider" := NULL;
  NEW."eventFilters" := '{}';
  IF NEW.watch->'filter' IS NOT NULL AND NEW.watch->'filter' <> 'null' THEN
    NEW."eventFilters" := jsonb_build_object('watch',NEW.watch->'filter');
  END IF;
  FOR sub IN SELECT jsonb_array_elements(NEW.subscriptions) LOOP
    k := sub->>'kind';
    CASE k
      WHEN 'webhook' THEN NEW."webhookEnabled" := true;
      WHEN 'git' THEN NEW."githubEnabled" := true;
      WHEN 'email' THEN NEW."emailSenders" := sub->>'senders';
      WHEN 'chat' THEN NEW."messageProvider" := sub->>'provider';
      ELSE CONTINUE;
    END CASE;
    conditions := sub - 'kind' - 'senders' - 'provider';
    IF conditions <> '{}' THEN
      NEW."eventFilters" := NEW."eventFilters" || jsonb_build_object(k, conditions);
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER routine_compat_output BEFORE INSERT OR UPDATE OF subscriptions, watch,
  "eventFilters", "webhookEnabled", "githubEnabled", "messageProvider", "emailSenders"
  ON routines FOR EACH ROW EXECUTE FUNCTION routine_project_subscriptions();
COMMIT;
