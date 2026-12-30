-- Optional per-bot skill scoping: true exposes all visible skills in the Space; false limits the bot to allowedSkillIds.
ALTER TABLE "bots" ADD COLUMN "allSkills" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "bots" ADD COLUMN "allowedSkillIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
