ALTER TABLE spaces ADD COLUMN "sharedPointAskGrant" TEXT,
  ADD CONSTRAINT point_ask_requires_manual_enrollment
  CHECK ("sharedPointAskGrant" IS NULL OR NOT "enrollOrganizationMembers");
ALTER TABLE artifacts ADD COLUMN "pointThreadId" TEXT;

-- Also cover older servers, provisioning and ownership transfers. The grant
-- writer locks the Space FOR UPDATE before re-reading its membership.
CREATE FUNCTION guard_point_ask_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT "sharedPointAskGrant" FROM spaces WHERE id = NEW."spaceId" FOR SHARE) IS NOT NULL THEN
    RAISE EXCEPTION 'Space is reserved for Point and Ask' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_point_ask_membership
  BEFORE INSERT OR UPDATE OF "spaceId", "userId" ON space_members
  FOR EACH ROW EXECUTE FUNCTION guard_point_ask_membership();
