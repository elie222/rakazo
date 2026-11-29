-- The separate skill create, update and delete tools are now skill_manage and skill_delete.
-- Rewrite saved settings once, so runtime code no longer needs to accept retired tool names.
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
