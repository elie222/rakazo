-- Keep observe grants writable by the previous application. New actions have their own
-- grant generation, even when enabled on the same pairing.
CREATE TABLE desktop_action_v1_grants (
  "deviceId" TEXT NOT NULL REFERENCES user_devices(id) ON DELETE CASCADE ON UPDATE CASCADE,
  action TEXT NOT NULL CHECK (action = 'user_computer_act'),
  "sessionId" TEXT NOT NULL,
  "credentialDigest" TEXT NOT NULL,
  revision UUID NOT NULL,
  allowed BOOLEAN NOT NULL,
  PRIMARY KEY ("deviceId", action)
);
ALTER TABLE desktop_action_v1_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY desktop_action_v1_grants_system ON desktop_action_v1_grants
  USING ((SELECT app_rls_bypass()));

CREATE VIEW desktop_v1_grants WITH (security_invoker = true) AS
  SELECT "deviceId", 'user_computer_observe'::text AS action, "sessionId", "credentialDigest", revision, allowed
    FROM desktop_observe_v1_grants
  UNION ALL
  SELECT "deviceId", action, "sessionId", "credentialDigest", revision, allowed FROM desktop_action_v1_grants;

ALTER TABLE external_effects ADD COLUMN "desktopActionGrantRevision" UUID,
  ADD COLUMN "desktopApprovalMessageId" TEXT,
  ADD CONSTRAINT desktop_action_effect_kind CHECK (
    "desktopActionGrantRevision" IS NULL OR kind = 'user_computer_act'
  ) NOT VALID;

-- A legacy default is chosen by the socket holder after the effect is claimed. Its
-- persisted request cannot prove which of the owner's computers it will target.
CREATE FUNCTION desktop_legacy_targets(request jsonb, device_id text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT NOT (request ? 'computerId') OR request->>'computerId' = device_id;
$$;

CREATE FUNCTION lock_desktop_action_route(owner_id text, action_name text) RETURNS void
LANGUAGE sql VOLATILE STRICT AS $$
  SELECT pg_advisory_xact_lock(hashtext('desktop-action-route:' || action_name), hashtext(owner_id));
$$;

-- Old workers write and claim effects as a tenant, which cannot see grant rows.
-- Expose only a trigger with fixed, schema-qualified reads and no caller-controlled SQL.
CREATE FUNCTION guard_legacy_desktop_action() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE owner_id text;
BEGIN
  SELECT r."userId" INTO owner_id FROM public.runs r WHERE r.id = NEW."runId" AND r."spaceId" = NEW."spaceId";
  PERFORM public.lock_desktop_action_route(owner_id, NEW.kind);
  IF EXISTS (
    SELECT 1 FROM public.user_devices d JOIN public.desktop_action_v1_grants g ON g."deviceId" = d.id
    WHERE d."userId" = owner_id AND d."revokedAt" IS NULL AND g.action = NEW.kind
      AND public.desktop_legacy_targets(NEW.request, d.id)
  ) THEN RAISE EXCEPTION 'Enrolled desktop action requires an explicitly bound invocation'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_legacy_desktop_action BEFORE INSERT OR UPDATE OF status, request, kind ON external_effects
  FOR EACH ROW WHEN (NEW.kind = 'user_computer_act' AND NEW."desktopActionGrantRevision" IS NULL AND NEW."desktopObserveGrantRevision" IS NULL
    AND NEW.status IN ('intended','approved','executing') AND (NEW.request->>'computerId') IS DISTINCT FROM 'this-computer')
  EXECUTE FUNCTION guard_legacy_desktop_action();
REVOKE ALL ON FUNCTION guard_legacy_desktop_action() FROM PUBLIC;

-- A run started by a message the owner sent in Rakazo. Delegation, routines and external
-- channel conversations retain their own execution paths.
CREATE FUNCTION desktop_owner_chat(r runs) RETURNS boolean LANGUAGE sql STABLE STRICT AS $$
  SELECT r.trigger IN ('user', 'follow_up') AND r."routineId" IS NULL AND r."delegatedFromRunId" IS NULL AND EXISTS (
    SELECT 1 FROM messages source
      JOIN threads t ON t.id = source."threadId"
      JOIN bots b ON b.id = r."botId" AND b."spaceId" = r."spaceId" AND b."userId" = r."userId"
    WHERE source.id = r."sourceMessageId" AND source.role = 'user' AND source."authorUserId" = r."userId"
      AND t.id = r."threadId" AND t."spaceId" = r."spaceId" AND t."externalConversationId" IS NULL AND t."groupId" IS NULL
  );
$$;

-- Only the authenticated answer transaction records the ID of the bot card it decrypted
-- and resolved for this effect. A status change on its own never authorizes delivery.
CREATE FUNCTION desktop_owner_approved_action(r runs, e external_effects) RETURNS boolean LANGUAGE sql STABLE STRICT AS $$
  SELECT desktop_owner_chat(r) AND e."runId" = r.id AND e."spaceId" = r."spaceId" AND EXISTS (
    SELECT 1 FROM messages card WHERE card.id = e."desktopApprovalMessageId" AND card.role = 'bot'
      AND card."threadId" = r."threadId" AND card."runId" = r.id AND card."botId" = r."botId"
  );
$$;

CREATE UNIQUE INDEX desktop_action_approval_card ON external_effects ("desktopApprovalMessageId")
  WHERE "desktopApprovalMessageId" IS NOT NULL;

CREATE FUNCTION guard_desktop_action_effect() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."desktopApprovalMessageId" IS NOT NULL OR (NEW."desktopActionGrantRevision" IS NOT NULL AND NEW.status <> 'intended')
    THEN RAISE EXCEPTION 'Desktop act requires its original approval card'; END IF;
    RETURN NEW;
  END IF;
  -- An older API cannot consume the pending card without recording who answered it.
  IF OLD."desktopActionGrantRevision" IS NOT NULL AND OLD.status = 'intended' AND NEW.status = 'approved'
    AND NEW."desktopApprovalMessageId" IS NULL THEN RAISE EXCEPTION 'Desktop action requires its original approval card'; END IF;
  -- A previous worker can see an approved row. It must not claim it through its
  -- ordinary execution path: the new owner stages the matching receipt before claiming.
  IF OLD."desktopActionGrantRevision" IS NOT NULL AND NEW.status = 'executing' AND OLD.status <> 'executing' AND NOT EXISTS (
    SELECT 1 FROM device_invocations i JOIN runs r ON r.id = OLD."runId"
    WHERE i."effectId" = OLD.id AND i.action = OLD.kind AND i.phase = 'queued'
      AND i."runId" = r.id AND i."spaceId" = r."spaceId" AND i."userId" = r."userId"
      AND i."actionVersion" = 1 AND device_invocation_matches(i,OLD) AND desktop_owner_approved_action(r,OLD)
  ) THEN RAISE EXCEPTION 'Desktop action requires its approved invocation'; END IF;
  IF NEW."desktopApprovalMessageId" IS DISTINCT FROM OLD."desktopApprovalMessageId" THEN
    IF OLD."desktopApprovalMessageId" IS NOT NULL OR OLD."desktopActionGrantRevision" IS NULL OR
       OLD.status <> 'intended' OR NEW.status <> 'approved' OR NOT EXISTS (
         SELECT 1 FROM runs r WHERE r.id = NEW."runId" AND desktop_owner_approved_action(r,NEW)
       )
    THEN RAISE EXCEPTION 'Invalid desktop action approval card'; END IF;
  END IF;
  IF NEW."desktopActionGrantRevision" IS DISTINCT FROM OLD."desktopActionGrantRevision"
    OR (OLD."desktopActionGrantRevision" IS NOT NULL AND
      (NEW.request IS DISTINCT FROM OLD.request OR NEW.kind IS DISTINCT FROM OLD.kind))
  THEN RAISE EXCEPTION 'Cannot change the original desktop action binding'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_desktop_action_effect BEFORE INSERT OR UPDATE OF "desktopActionGrantRevision", "desktopApprovalMessageId", request, kind, status
  ON external_effects FOR EACH ROW EXECUTE FUNCTION guard_desktop_action_effect();

-- The approved effect already owns the action arguments, including any text typed by the
-- user. Bind that immutable JSON to the receipt without storing the text a second time.
CREATE FUNCTION desktop_request_digest(request jsonb) RETURNS bytea LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT sha256(convert_to(request::text, 'UTF8'));
$$;

ALTER TABLE device_invocations ADD COLUMN "desktopRequestDigest" BYTEA,
  DROP CONSTRAINT device_invocations_action_binding,
  ADD CONSTRAINT device_invocations_action_binding CHECK (
    (action = 'android.app_usage.today' AND "packageName" IS NOT NULL AND
      "desktopApp" IS NULL AND "desktopQuery" IS NULL AND "desktopRequestDigest" IS NULL AND
      "desktopGrantEpoch" IS NULL AND "desktopLeaseOwner" IS NULL AND "desktopLeaseFence" IS NULL AND "desktopReceivedAt" IS NULL)
    OR (action IN ('user_computer_observe','user_computer_act') AND "packageName" IS NULL AND
      "desktopApp" IS NOT NULL AND length("desktopApp") BETWEEN 1 AND 60 AND
      (CASE WHEN action = 'user_computer_observe' THEN "desktopRequestDigest" IS NULL AND
        ("desktopQuery" IS NULL OR length("desktopQuery") BETWEEN 1 AND 200)
       ELSE "desktopQuery" IS NULL AND "desktopRequestDigest" IS NOT NULL AND octet_length("desktopRequestDigest") = 32 END) AND
      "desktopGrantEpoch" IS NOT NULL AND "desktopLeaseOwner" IS NOT NULL AND length("desktopLeaseOwner") > 0 AND
      "desktopLeaseFence" IS NOT NULL AND "desktopLeaseFence" > 0 AND
      ("desktopReceivedAt" IS NULL OR phase IN ('claimed','uncertain')))
  ) NOT VALID;

CREATE OR REPLACE FUNCTION device_invocation_matches(i device_invocations, e external_effects) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE i.action
    WHEN 'android.app_usage.today' THEN e."desktopObserveGrantRevision" IS NULL AND e."desktopActionGrantRevision" IS NULL AND
      e.request = jsonb_build_object('deviceId', i."deviceId", 'action', i.action, 'version', i."actionVersion",
                                    'input', jsonb_build_object('packageName', i."packageName"))
    WHEN 'user_computer_observe' THEN e."desktopObserveGrantRevision" = i."desktopGrantEpoch" AND
      e.request = jsonb_strip_nulls(jsonb_build_object('computerId', i."deviceId", 'app', i."desktopApp", 'query', i."desktopQuery"))
    WHEN 'user_computer_act' THEN e."desktopActionGrantRevision" = i."desktopGrantEpoch" AND
      e.request->>'computerId' = i."deviceId" AND e.request->>'app' = i."desktopApp" AND
      jsonb_typeof(e.request->'actions') = 'array' AND desktop_request_digest(e.request) = i."desktopRequestDigest"
    ELSE false
  END;
$$;

CREATE OR REPLACE FUNCTION guard_device_invocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.phase <> 'queued' THEN
      RAISE EXCEPTION 'A new device invocation must be queued';
    END IF;
    -- Never adopt a previously executing effect: its operation might already have run.
    PERFORM e.id FROM external_effects e
      JOIN runs r ON r.id = e."runId" AND r."spaceId" = e."spaceId"
      JOIN user_devices d ON d.id = NEW."deviceId" AND d."userId" = r."userId"
      WHERE e.id = NEW."effectId" AND e.status = 'approved'
        AND e."spaceId" = NEW."spaceId" AND r.id = NEW."runId" AND r."userId" = NEW."userId"
      FOR UPDATE OF e FOR SHARE OF r,d;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing matching approved device effect'; END IF;
  ELSE
    IF (to_jsonb(NEW) - 'phase' - 'desktopReceivedAt') IS DISTINCT FROM
        (to_jsonb(OLD) - 'phase' - 'desktopReceivedAt') OR NOT (
      NEW.phase = OLD.phase OR (OLD.phase = 'queued' AND NEW.phase IN ('claimed','expired','uncertain'))
      OR (OLD.phase = 'claimed' AND NEW.phase = 'uncertain')
    ) THEN RAISE EXCEPTION 'Invalid device invocation transition'; END IF;
    IF NEW."desktopReceivedAt" IS DISTINCT FROM OLD."desktopReceivedAt" AND NOT (
      OLD."desktopGrantEpoch" IS NOT NULL AND OLD.phase = 'claimed' AND NEW.phase = 'claimed'
      AND OLD."desktopReceivedAt" IS NULL AND NEW."desktopReceivedAt" IS NOT NULL AND
      isfinite(NEW."desktopReceivedAt")
    ) THEN RAISE EXCEPTION 'Invalid native desktop claim'; END IF;
    IF OLD.phase = 'queued' AND NEW.phase = 'uncertain' THEN
      -- A queued receipt cannot infer uncertainty. It can preserve that outcome only
      -- if its original, independently settled effect already records it.
      PERFORM e.id FROM external_effects e
        JOIN runs r ON r.id = e."runId" AND r."spaceId" = e."spaceId"
        WHERE e.id = OLD."effectId" AND e.status = 'uncertain' AND e.kind = OLD.action
          AND e."spaceId" = OLD."spaceId" AND r.id = OLD."runId" AND r."userId" = OLD."userId"
          AND device_invocation_matches(OLD, e)
        FOR UPDATE OF e FOR SHARE OF r;
      IF NOT FOUND THEN RAISE EXCEPTION 'Queued receipt requires its matching uncertain device effect'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION arm_device_invocation_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- At transaction end the independent approval owner must have claimed the exact effect.
  -- A missing queue or failed add_job must roll the effect and invocation back together.
  IF NOT EXISTS (
    SELECT 1 FROM device_invocations i
      JOIN external_effects e ON e.id = i."effectId" AND e."runId" = i."runId" AND e."spaceId" = i."spaceId"
      JOIN runs r ON r.id = i."runId" AND r."userId" = i."userId" AND r."spaceId" = i."spaceId"
      JOIN user_devices d ON d.id = i."deviceId" AND d."userId" = i."userId"
      WHERE i.id = NEW.id AND i.phase = 'queued' AND e.status = 'executing' AND e.kind = i.action
        AND device_invocation_matches(i, e)
        AND (i."desktopRequestDigest" IS NULL OR desktop_owner_approved_action(r,e))
        AND (i."desktopGrantEpoch" IS NULL OR EXISTS (
          SELECT 1 FROM desktop_v1_grants g
            JOIN "session" s ON s.id = g."sessionId" AND s."userId" = i."userId"
            JOIN "user" u ON u.id = s."userId"
          WHERE g."deviceId" = d.id AND g.action = i.action AND g.allowed AND g.revision = i."desktopGrantEpoch"
            AND g."sessionId" = d."sessionId" AND g."credentialDigest" = d."tokenHash"
            AND d."revokedAt" IS NULL AND d.platform IN ('win32','darwin') AND u."deactivatedAt" IS NULL
            AND s."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
        ))
  ) THEN RAISE EXCEPTION 'Device invocation requires an atomic effect claim with its original binding'; END IF;
  PERFORM graphile_worker.add_job(
    CASE WHEN NEW."desktopRequestDigest" IS NOT NULL THEN 'device.invocation-expire.v3'
         WHEN NEW.action = 'user_computer_observe' THEN 'device.invocation-expire.v2'
         ELSE 'device.invocation-expire' END, json_build_object('invocationId', NEW.id),
    run_at => NEW.deadline, job_key => 'device.invocation-expire:' || NEW.id);
  RETURN NULL;
END;
$$;
