-- Additive: the previous release never writes this column, so its skills stay shared.
ALTER TABLE "taught_skills" ADD COLUMN "memberUserId" TEXT;

-- A skill taught on a member's own computer reaches only that member, as their private chat
-- does, so a query that forgets the member filter still returns none.
ALTER POLICY taught_skills_tenant ON "taught_skills"
  USING ("spaceId" = NULLIF(current_setting('app.space_id', true), '')
    AND ("memberUserId" IS NULL
      OR "memberUserId" = NULLIF(current_setting('app.user_id', true), '')));
