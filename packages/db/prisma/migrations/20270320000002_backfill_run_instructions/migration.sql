-- Run separately so the column-add lock is released before copying ciphertext.
DO $$
BEGIN
  IF EXISTS (SELECT FROM tasks t LEFT JOIN runs r ON r."taskId" = t.id
    WHERE r.id IS NULL OR (r."spaceId", r."threadId", r."botId", r."userId")
      IS DISTINCT FROM (t."spaceId", t."threadId", t."botId", t."userId")) THEN
    RAISE EXCEPTION 'Unpaired tasks or different run owners require review';
  END IF;
END $$;

UPDATE runs r SET prompt = t.prompt, "routinePromptRaw" = t."routinePromptRaw",
  "routinePromptSnapshot" = t."routinePromptSnapshot", "routinePromptLength" = t."routinePromptLength",
  "routineScript" = t."routineScript", "codeModeActivity" = t."codeModeActivity"
FROM tasks t WHERE t.id = r."taskId" AND r.prompt IS NULL
  AND (r."spaceId", r."threadId", r."botId", r."userId") =
      (t."spaceId", t."threadId", t."botId", t."userId");

ALTER TABLE runs ALTER COLUMN prompt SET NOT NULL;
ALTER TABLE task_callbacks ADD CONSTRAINT "task_callbacks_run_fkey"
  FOREIGN KEY ("taskId") REFERENCES runs("taskId") ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
