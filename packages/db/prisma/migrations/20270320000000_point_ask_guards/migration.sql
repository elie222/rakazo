-- Never temporarily enroll a new organization member in a reserved default Space.
CREATE OR REPLACE FUNCTION ensure_default_space_membership() RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO "space_members" (
    "id", "spaceId", "organizationId", "userId", "role", "createdAt"
  )
  SELECT
    'default-space-member:' || NEW."id",
    space."id",
    NEW."organizationId",
    NEW."userId",
    NEW."role",
    NEW."createdAt"
  FROM "spaces" AS space
  WHERE space."organizationId" = NEW."organizationId"
    AND space."isDefault"
    AND space."sharedPointAskGrant" IS NULL
  FOR SHARE OF space
  ON CONFLICT ("spaceId", "userId") DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER TABLE artifacts
  ADD COLUMN "pointGrantId" TEXT,
  ADD COLUMN "pointPending" BOOLEAN NOT NULL DEFAULT false;

-- Older runtimes cannot safely resolve these attachments. Keep the version
-- check even for system requests. Only the locked upload/send transaction
-- and maintenance jobs can see staged bytes before a message commits.
CREATE POLICY point_ask_artifacts ON artifacts AS RESTRICTIVE
  USING ("pointThreadId" IS NULL OR (
    current_setting('app.point_ask_version', true) = '1'
    AND (NOT "pointPending" OR "userId" = current_setting('app.point_upload_user', true)
         OR current_setting('app.space_id', true) = '')
  ));
