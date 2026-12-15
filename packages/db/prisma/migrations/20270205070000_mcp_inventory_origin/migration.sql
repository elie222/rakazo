-- A personal server's home can move across organizations. Existing rows have no
-- reliable creation history, so leave their origin unknown and out of member counts.
ALTER TABLE mcp_servers ADD COLUMN "inventoryOrganizationId" TEXT;

CREATE FUNCTION mcp_inventory_origin() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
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
