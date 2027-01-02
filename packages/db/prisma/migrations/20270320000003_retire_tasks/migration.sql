-- deferred
-- Recheck after the last paired writer has drained. Never discard unpaired work.
ALTER TABLE task_callbacks VALIDATE CONSTRAINT "task_callbacks_run_fkey";
DO $$
BEGIN
  IF EXISTS (SELECT FROM tasks t WHERE NOT EXISTS (SELECT FROM runs r WHERE r."taskId" = t.id)) THEN
    RAISE EXCEPTION 'Unpaired tasks require review before retiring tasks';
  END IF;
END $$;
ALTER TABLE runs ALTER COLUMN prompt SET NOT NULL;
DROP TRIGGER bridge_run_delete ON runs;
DROP FUNCTION remove_run_task();
DROP TRIGGER bridge_run_insert ON runs;
DROP TRIGGER bridge_run_edit ON runs;
DROP TRIGGER bridge_task_edit ON tasks;
DROP FUNCTION bridge_run_instructions();
DROP FUNCTION mirror_run_instructions();
ALTER TABLE task_callbacks DROP CONSTRAINT "task_callbacks_taskId_fkey";
ALTER TABLE task_callbacks RENAME CONSTRAINT "task_callbacks_run_fkey" TO "task_callbacks_taskId_fkey";
ALTER TABLE runs DROP CONSTRAINT "runs_taskId_fkey";
DROP TABLE tasks;
DROP INDEX "runs_taskId_idx";
