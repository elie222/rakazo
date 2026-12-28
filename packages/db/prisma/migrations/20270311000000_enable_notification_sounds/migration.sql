ALTER TABLE "user" ALTER COLUMN "notificationSounds" SET DEFAULT true;
UPDATE "user" SET "notificationSounds" = true WHERE "notificationSounds" = false;
