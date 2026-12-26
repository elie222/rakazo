ALTER TABLE "user_devices"
  ADD COLUMN "appUsageAccessAllowed" BOOLEAN,
  ADD COLUMN "appUsageAccessObservedAt" TIMESTAMP(3);
