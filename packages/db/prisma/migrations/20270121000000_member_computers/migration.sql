-- Additive: the previous release never writes this column and finds no member computer.
ALTER TABLE "computers" ADD COLUMN "memberBotId" TEXT;

-- NOT VALID commits without scanning computers under the lock; validated in a later migration.
ALTER TABLE "computers" ADD CONSTRAINT "computers_memberBotId_fkey" FOREIGN KEY ("memberBotId") REFERENCES "bots"("id") ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;

-- The previous release writes only the scopes it already had, so the wider check accepts its rows.
ALTER TABLE "computers" DROP CONSTRAINT "computers_scope_check";
ALTER TABLE "computers" ADD CONSTRAINT "computers_scope_check"
  CHECK ("scope" IN ('team', 'dedicated', 'member')) NOT VALID;
