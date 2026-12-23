-- Sole statement so CREATE INDEX CONCURRENTLY runs outside an implicit transaction. One live
-- lesson per bot, or per member on their own computer: the previous release writes only shared
-- lessons, which this keeps to one per bot as the index it replaces did.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "taught_skills_bot_member_recording_key"
  ON "taught_skills"("botId", COALESCE("memberUserId", '')) WHERE status = 'recording';
