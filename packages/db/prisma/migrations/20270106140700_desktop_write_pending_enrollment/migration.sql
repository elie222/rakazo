-- Apply this to existing shell installations as well as new ones.
DO $migration$
BEGIN
CREATE OR REPLACE FUNCTION desktop_write_blocks_enrollment(owner_id text, device_id text, allowing boolean) RETURNS boolean
LANGUAGE sql STABLE STRICT AS $$
  -- The first decision (even a denial) switches the route. Revoking an existing grant stays immediate.
  SELECT (allowing OR NOT EXISTS (SELECT 1 FROM desktop_action_v1_grants WHERE "deviceId" = device_id))
    AND EXISTS (SELECT 1 FROM external_effects e JOIN runs r ON r.id = e."runId" AND r."spaceId" = e."spaceId"
    WHERE r."userId" = owner_id AND e.kind IN ('user_computer_act','user_computer_shell')
      AND (e.status = 'executing' OR
        (e.status IN ('intended','approved') AND r.status NOT IN ('cancelled','completed','failed')))
      AND e."desktopActionGrantRevision" IS NULL AND desktop_legacy_targets(e.request, device_id));
$$;

-- The preceding API calls this function before allowing a grant and can return its normal conflict.
CREATE OR REPLACE FUNCTION desktop_write_in_flight(owner_id text, device_id text) RETURNS boolean
LANGUAGE sql STABLE STRICT AS $$
  SELECT desktop_write_blocks_enrollment(owner_id, device_id, true);
$$;

CREATE OR REPLACE FUNCTION guard_desktop_write_enrollment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE owner_id text;
BEGIN
  SELECT d."userId" INTO owner_id FROM user_devices d WHERE d.id = NEW."deviceId";
  PERFORM lock_desktop_action_route(owner_id, NEW.action);
  IF desktop_write_blocks_enrollment(owner_id, NEW."deviceId", NEW.allowed)
  THEN RAISE EXCEPTION 'Finish the pending desktop action before changing this permission'; END IF;
  RETURN NEW;
END;
$$;
END;
$migration$;
