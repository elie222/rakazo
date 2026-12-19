-- Additive: the previous release never reads this column.
ALTER TABLE "user" ADD COLUMN "openLinksWithoutPrompt" BOOLEAN NOT NULL DEFAULT false;
