ALTER TABLE "user_devices"
  ADD COLUMN "appUsageVersion" INTEGER,
  ADD COLUMN "appUsageObservedAt" TIMESTAMP(3);
