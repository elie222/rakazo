-- One statement keeps the local timeout and all DDL atomic for migration retries.
DO $migration$
BEGIN
-- Concurrent index builds in this deploy disable the connection-wide lock timeout.
SET LOCAL lock_timeout = '5s';
-- Invalidate inventory reads even when the manager has another Space open.
-- NOTIFY coalesces identical envelopes in a transaction.
CREATE FUNCTION signal_integration_inventory(team text) RETURNS void
LANGUAGE sql STRICT SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT pg_notify('rakazo_events', json_build_object(
    'topic', 'space-changes:inventory:' || "userId", 'payload', 'integrationInventory'
  )::text)
  FROM "member"
  WHERE "organizationId" = team AND role ~ '(^|,)\s*(owner|admin)\s*(,|$)';
$$;

-- MCP sources added through Integrations can also move to another Space.
ALTER TABLE capability_installs ADD COLUMN "inventoryOrganizationId" TEXT;
CREATE TRIGGER capability_inventory_origin BEFORE INSERT OR UPDATE OF "inventoryOrganizationId"
ON capability_installs FOR EACH ROW WHEN (NEW.kind = 'mcp') EXECUTE FUNCTION mcp_inventory_origin();

-- Match personal items to the same current, non-guest membership as the inventory.
-- A server moved outside its original organization must not signal the destination.
CREATE FUNCTION signal_integration_item() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  before_active boolean;
  after_active boolean;
  origin text;
  renamed boolean := false;
  before_plugin boolean := false;
  after_plugin boolean := false;
BEGIN
  IF TG_TABLE_NAME IN ('mcp_servers', 'capability_installs') THEN
    IF TG_TABLE_NAME = 'mcp_servers' THEN
      before_plugin := OLD."installId" IS NOT NULL;
      after_plugin := NEW."installId" IS NOT NULL;
      before_active := OLD.enabled;
      after_active := NEW.enabled;
    ELSE
      before_active := OLD.kind = 'mcp';
      after_active := NEW.kind = 'mcp';
    END IF;
    origin := coalesce(OLD."inventoryOrganizationId", NEW."inventoryOrganizationId");
    IF origin IS NULL AND coalesce(OLD."organizationId", NEW."organizationId") IS NULL THEN
      RETURN NULL;
    END IF;
  ELSE
    renamed := OLD.provider IS DISTINCT FROM NEW.provider;
    before_active := OLD.status = 'connected';
    after_active := NEW.status = 'connected';
  END IF;

  IF NOT (coalesce(before_active, false) OR coalesce(after_active, false)) THEN
    RETURN NULL;
  END IF;
  IF NOT renamed AND (before_active, before_plugin, OLD."organizationId", OLD."spaceId", OLD."userId")
      IS NOT DISTINCT FROM (after_active, after_plugin, NEW."organizationId", NEW."spaceId", NEW."userId") THEN
    RETURN NULL;
  END IF;

  PERFORM signal_integration_inventory(team) FROM (
    SELECT OLD."organizationId" AS team WHERE before_active
    UNION
    SELECT NEW."organizationId" WHERE after_active
    UNION
    SELECT sm."organizationId" FROM space_members sm
    JOIN "member" m USING ("organizationId", "userId")
    JOIN spaces s ON s.id = sm."spaceId"
    WHERE s."deletingAt" IS NULL AND m.role <> 'guest'
      AND (origin IS NULL OR sm."organizationId" = origin)
      AND ((before_active AND (before_plugin OR sm."spaceId" = OLD."spaceId") AND sm."userId" = OLD."userId")
        OR (after_active AND (after_plugin OR sm."spaceId" = NEW."spaceId") AND sm."userId" = NEW."userId"))
  ) affected;
  RETURN NULL;
END;
$$;

CREATE TRIGGER inventory_app_change
AFTER INSERT OR DELETE OR UPDATE OF status, provider, "organizationId", "spaceId", "userId"
ON connections FOR EACH ROW EXECUTE FUNCTION signal_integration_item();
CREATE TRIGGER inventory_server_change
AFTER INSERT OR DELETE OR UPDATE OF enabled, "installId", "organizationId", "spaceId", "userId"
ON mcp_servers FOR EACH ROW EXECUTE FUNCTION signal_integration_item();

CREATE TRIGGER inventory_source_change
AFTER INSERT OR DELETE OR UPDATE OF kind, "organizationId", "spaceId", "userId"
ON capability_installs FOR EACH ROW EXECUTE FUNCTION signal_integration_item();

-- Membership can change in bulk. Notify the managers once per affected organization.
CREATE FUNCTION signal_inventory_membership() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM signal_integration_inventory(team)
  FROM (SELECT DISTINCT "organizationId" AS team FROM changed_members) affected;
  -- A membership change can supply or remove the only usable landing Space.
  PERFORM pg_notify('rakazo_events', json_build_object(
    'topic', 'organization-changes:' || "userId", 'payload', ''
  )::text)
  FROM (SELECT DISTINCT "userId" FROM changed_members) affected;
  RETURN NULL;
END;
$$;

CREATE TRIGGER inventory_member_added AFTER INSERT ON space_members
REFERENCING NEW TABLE AS changed_members FOR EACH STATEMENT EXECUTE FUNCTION signal_inventory_membership();
CREATE TRIGGER inventory_member_removed AFTER DELETE ON space_members
REFERENCING OLD TABLE AS changed_members FOR EACH STATEMENT EXECUTE FUNCTION signal_inventory_membership();

CREATE FUNCTION signal_inventory_organization() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM signal_integration_inventory(NEW."organizationId");
  IF TG_TABLE_NAME = 'spaces' THEN
    -- A plugin can live outside the organization where it was enabled.
    PERFORM signal_integration_inventory(team) FROM (
      SELECT DISTINCT server."inventoryOrganizationId" AS team FROM mcp_servers server
      JOIN "member" m ON m."organizationId" = server."inventoryOrganizationId" AND m."userId" = server."userId"
      WHERE server."spaceId" = NEW.id AND server."installId" IS NOT NULL AND server.enabled
        AND server."inventoryOrganizationId" <> NEW."organizationId" AND m.role <> 'guest'
    ) affected;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER inventory_space_deletion AFTER UPDATE OF "deletingAt" ON spaces FOR EACH ROW
WHEN ((OLD."deletingAt" IS NULL) <> (NEW."deletingAt" IS NULL))
EXECUTE FUNCTION signal_inventory_organization();

-- A guest may retain all their Space memberships during an upgrade or removal.
CREATE TRIGGER inventory_guest_change AFTER UPDATE OF role ON "member" FOR EACH ROW
WHEN ((OLD.role = 'guest') <> (NEW.role = 'guest'))
EXECUTE FUNCTION signal_inventory_organization();

-- Organization settings route through a live landing Space. Refresh the affected
-- members' landing choice and ringing calls independently of later cleanup or retries.
CREATE FUNCTION signal_landing_space_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM pg_notify('rakazo_events', json_build_object(
    'topic', prefix || "userId", 'payload', ''
  )::text)
  FROM space_members CROSS JOIN (VALUES ('organization-changes:'), ('incoming-calls:')) AS topics(prefix)
  WHERE "spaceId" = NEW.id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER landing_space_change AFTER UPDATE OF "pausedAt", "deletingAt" ON spaces
FOR EACH ROW WHEN ((OLD."pausedAt" IS NULL) <> (NEW."pausedAt" IS NULL)
                OR (OLD."deletingAt" IS NULL) <> (NEW."deletingAt" IS NULL))
EXECUTE FUNCTION signal_landing_space_change();
END;
$migration$;
