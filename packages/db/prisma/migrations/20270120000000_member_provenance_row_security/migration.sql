-- Routines, scratchpad items and pages made in a member's private chat reach only that member,
-- as the chat itself does, so a query that forgets the member filter still returns none.
ALTER POLICY routines_tenant ON "routines"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND ("memberUserId" IS NULL
      OR "memberUserId" = NULLIF(current_setting('app.user_id', true), '')));

ALTER POLICY scratchpad_items_tenant ON "scratchpad_items"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND ("memberUserId" IS NULL
      OR "memberUserId" = NULLIF(current_setting('app.user_id', true), '')));

ALTER POLICY pages_tenant ON "pages"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND "userId" = NULLIF(current_setting('app.user_id', true), '')
    AND ("memberUserId" IS NULL
      OR "memberUserId" = NULLIF(current_setting('app.user_id', true), '')));

ALTER POLICY page_versions_tenant ON "page_versions"
  USING (EXISTS (
    SELECT 1 FROM "pages" p
    WHERE p."id" = "page_versions"."pageId"
      AND p."spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND p."userId" = NULLIF(current_setting('app.user_id', true), '')
      AND (p."memberUserId" IS NULL
        OR p."memberUserId" = NULLIF(current_setting('app.user_id', true), ''))
  ));
