-- This table authorizes user_computer_observe v1 only. Keeping a revoked row prevents a
-- previously enrolled computer from silently switching back to legacy observation.
CREATE TABLE desktop_observe_v1_grants (
  "deviceId" TEXT PRIMARY KEY REFERENCES user_devices(id) ON DELETE CASCADE ON UPDATE CASCADE,
  "sessionId" TEXT NOT NULL,
  "credentialDigest" TEXT NOT NULL,
  revision UUID NOT NULL,
  allowed BOOLEAN NOT NULL
);

ALTER TABLE desktop_observe_v1_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY desktop_observe_v1_grants_system ON desktop_observe_v1_grants
  USING ((SELECT app_rls_bypass()));
