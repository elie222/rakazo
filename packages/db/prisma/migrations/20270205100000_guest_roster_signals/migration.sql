-- Space and account cleanup can remove the final guest membership without a route.
-- Only managers see guests on the organization roster. NOTIFY waits for commit.
CREATE FUNCTION signal_guest_departures() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_notify('rakazo_events', json_build_object(
    'topic', 'organization-changes:' || "userId", 'payload', ''
  )::text)
  FROM "member"
  WHERE "organizationId" IN (SELECT "organizationId" FROM departed WHERE role = 'guest')
    AND role ~ '(^|,)\s*(owner|admin)\s*(,|$)';
  RETURN NULL;
END;
$$;

CREATE TRIGGER guest_roster_departure AFTER DELETE ON "member"
REFERENCING OLD TABLE AS departed FOR EACH STATEMENT EXECUTE FUNCTION signal_guest_departures();
