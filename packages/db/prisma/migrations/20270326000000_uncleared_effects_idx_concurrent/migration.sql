-- Sole statement so tool calls stay writable while the index builds. Finds the tool requests and
-- results still to clear; its condition must match `clearEndedRunEffects`.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "external_effects_uncleared_idx" ON "external_effects" ("id")
WHERE "kind" <> 'media_generation_job' AND ("request" <> '{}'::jsonb OR "result" IS NOT NULL);
