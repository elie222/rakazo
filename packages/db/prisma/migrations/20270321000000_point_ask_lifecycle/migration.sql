-- A legacy remover commits guest status before attempting a handover that
-- the reservation forbids. Reject that transaction before any role change.
-- Compatible handlers hold the organization membership lock and pause each
-- reserved Space under its work lock before demoting the departing owner.
CREATE FUNCTION guard_reserved_space_departure() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM space_members sm
    JOIN spaces s ON s.id = sm."spaceId"
    WHERE sm."organizationId" = OLD."organizationId" AND sm."userId" = OLD."userId"
      AND s."sharedPointAskGrant" IS NOT NULL
      AND (current_setting('app.point_ask_version', true) IS DISTINCT FROM '1'
           OR s."pausedAt" IS NULL)
  ) THEN
    RAISE EXCEPTION 'Reserved Space removal requires an upgraded handler'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER guard_reserved_space_departure
  BEFORE UPDATE OF role ON "member"
  FOR EACH ROW WHEN (OLD.role <> 'guest' AND NEW.role = 'guest')
  EXECUTE FUNCTION guard_reserved_space_departure();

-- The first draft published uploads immediately. Even encrypted message
-- blocks retain artifactId for lookups. Never infer consent from a filename,
-- a different thread, or a later grant. Keep the original bytes intact.
UPDATE artifacts a SET "pointPending" = true
WHERE a."pointThreadId" IS NOT NULL AND a."pointGrantId" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM messages m
    WHERE m."threadId" = a."pointThreadId" AND m.role = 'user'
      AND (m.blocks @> jsonb_build_array(jsonb_build_object('artifactId', a.id))
        OR m.blocks @> jsonb_build_array(jsonb_build_object('kind', 'point_source', 'imageArtifactId', a.id)))
  );
