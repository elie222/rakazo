-- A member's private chat, its messages, events and files reach only that member, as their
-- private memory already does, so a query that forgets the member filter still returns none.
ALTER POLICY threads_tenant ON "threads"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND ("memberUserId" IS NULL
      OR "memberUserId" = NULLIF(current_setting('app.user_id', true), '')));

-- A person writes to a private bot only in their own chat: the bot's shared chat takes no new
-- message from a person, so a release that still routes by bot cannot write a member's words
-- where the Space reads them. The bot's own replies still finish there.
ALTER POLICY messages_tenant ON "messages"
  USING (EXISTS (
    SELECT 1 FROM "threads" t
    WHERE t."id" = "messages"."threadId"
      AND t."spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND (t."memberUserId" IS NULL
        OR t."memberUserId" = NULLIF(current_setting('app.user_id', true), ''))
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM "threads" t
    WHERE t."id" = "messages"."threadId"
      AND t."spaceId" = NULLIF(current_setting('app.space_id', true), '')
      AND (t."memberUserId" IS NULL
        OR t."memberUserId" = NULLIF(current_setting('app.user_id', true), ''))
      AND ("messages"."role" <> 'user' OR NOT EXISTS (
        SELECT 1 FROM "bots" b
        WHERE b."id" = t."botId" AND b."conversationMode" = 'private'
      ))
  ));

ALTER POLICY events_tenant ON "events"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND EXISTS (
      SELECT 1 FROM "threads" t
      WHERE t."id" = "events"."threadId"
        AND (t."memberUserId" IS NULL
          OR t."memberUserId" = NULLIF(current_setting('app.user_id', true), ''))
    ));

ALTER POLICY artifacts_tenant ON "artifacts"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND ("memberUserId" IS NULL
      OR "memberUserId" = NULLIF(current_setting('app.user_id', true), '')));
