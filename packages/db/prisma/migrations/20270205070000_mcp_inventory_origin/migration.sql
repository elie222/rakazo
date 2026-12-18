-- One statement keeps the local timeout and all DDL atomic for migration retries.
DO $migration$
BEGIN
-- Concurrent index builds in this deploy disable the connection-wide lock timeout.
SET LOCAL lock_timeout = '5s';
-- A personal server's home can move across organizations. Existing rows have no
-- reliable creation history, so leave their origin unknown and out of member counts.
ALTER TABLE mcp_servers ADD COLUMN "inventoryOrganizationId" TEXT;

CREATE FUNCTION mcp_inventory_origin() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Plugin connectors supply the enabling organization. Older writers leave it unknown.
    IF TG_TABLE_NAME = 'mcp_servers' THEN
      IF NEW."accountOfId" IS NOT NULL THEN
        SELECT "inventoryOrganizationId" INTO NEW."inventoryOrganizationId"
        FROM mcp_servers WHERE id = NEW."accountOfId" AND "userId" = NEW."userId";
        RETURN NEW;
      END IF;
      IF NEW."installId" IS NOT NULL THEN RETURN NEW; END IF;
    END IF;
    SELECT "organizationId" INTO NEW."inventoryOrganizationId"
    FROM spaces WHERE id = NEW."spaceId" AND NEW."organizationId" IS NULL;
  ELSE
    NEW."inventoryOrganizationId" := OLD."inventoryOrganizationId";
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mcp_inventory_origin BEFORE INSERT OR UPDATE OF "inventoryOrganizationId" ON mcp_servers
FOR EACH ROW EXECUTE FUNCTION mcp_inventory_origin();
END;
$migration$;
