-- deferred
-- The previous release does not know skill_manage: saving its settings rejects the name, and its
-- reader drops it, which would turn skill writes back on. The new code reads the retired names as
-- skill_manage already, so this rewrite waits one deploy, once nothing running knows only the old
-- names.
-- The separate skill create, update and delete tools are now skill_manage and skill_delete.
-- Rewrite saved settings once. Archives written before the merge still carry the retired names,
-- so the reader keeps its aliases for them.
UPDATE "bots"
SET "disabledBuiltinTools" = (
  SELECT array_agg(tool ORDER BY tool)
  FROM (
    SELECT DISTINCT
      CASE
        WHEN tool IN ('skill_create', 'skill_update') THEN 'skill_manage'
        ELSE tool
      END AS tool
    FROM unnest("disabledBuiltinTools") AS tool
  ) merged
)
WHERE "disabledBuiltinTools" && ARRAY['skill_create', 'skill_update']::text[];
