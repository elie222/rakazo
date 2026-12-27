-- Both releases hold the same artifact family lock. An older writer only sees published
-- versions, so move its insert past the reservations if it picked a reserved number.
-- The uploader consumes its own reservation before inserting, even on recovery.
CREATE FUNCTION protect_attachment_reservations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  next_version integer;
BEGIN
  SELECT max(u.version) + 1 INTO next_version
  FROM attachment_uploads u JOIN runs r ON r.id = u."runId"
  WHERE r."spaceId" = NEW."spaceId" AND r."botId" = NEW."botId"
    AND u."groupId" IS NOT DISTINCT FROM NEW."groupId"
    AND u."memberUserId" IS NOT DISTINCT FROM NEW."memberUserId"
    AND lower(u.name) = lower(NEW.name)
  HAVING bool_or(u.version = NEW.version);

  NEW.version := coalesce(next_version, NEW.version);
  RETURN NEW;
END;
$$;

CREATE TRIGGER protect_attachment_reservations
BEFORE INSERT ON artifacts
FOR EACH ROW WHEN (
  NEW."botId" IS NOT NULL AND NOT NEW.standalone
  AND NEW."mimeType" <> 'text/html;profile=mcp-app'
  AND NEW."mimeType" NOT LIKE '%;profile=step-screenshot'
)
EXECUTE FUNCTION protect_attachment_reservations();
