-- deferred
-- Sole statement so DROP INDEX CONCURRENTLY runs outside an implicit transaction. The index above
-- enforces the same rule for every lesson the previous release writes.
DROP INDEX CONCURRENTLY IF EXISTS "taught_skills_botId_recording_key";
