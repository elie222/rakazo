-- compat-shim(after v0.46.0): previous releases insert the task before the run.
-- Keep the original task id and thread for the authenticated ciphertext.
ALTER TABLE runs
  ADD COLUMN prompt TEXT,
  ADD COLUMN "routinePromptRaw" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "routinePromptSnapshot" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "routinePromptLength" INTEGER,
  ADD COLUMN "routineScript" TEXT,
  ADD COLUMN "codeModeActivity" TEXT;

CREATE FUNCTION bridge_run_instructions() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prior tasks%ROWTYPE;
BEGIN
  IF NEW.prompt IS NULL THEN
    SELECT * INTO STRICT prior FROM tasks WHERE id = NEW."taskId";
    IF (NEW."spaceId", NEW."threadId", NEW."botId", NEW."userId") IS DISTINCT FROM
       (prior."spaceId", prior."threadId", prior."botId", prior."userId") THEN
      RAISE EXCEPTION 'Cannot move instructions across run owners';
    END IF;
    NEW.prompt := prior.prompt;
    NEW."routinePromptRaw" := prior."routinePromptRaw";
    NEW."routinePromptSnapshot" := prior."routinePromptSnapshot";
    NEW."routinePromptLength" := prior."routinePromptLength";
    NEW."routineScript" := prior."routineScript";
    NEW."codeModeActivity" := prior."codeModeActivity";
  ELSE
    INSERT INTO tasks (id, "spaceId", "threadId", "botId", "userId", status, prompt,
      "routinePromptRaw", "routinePromptSnapshot", "routinePromptLength", "routineScript",
      "codeModeActivity", "createdAt", "updatedAt")
    VALUES (NEW."taskId", NEW."spaceId", NEW."threadId", NEW."botId", NEW."userId", NEW.status,
      NEW.prompt, NEW."routinePromptRaw", NEW."routinePromptSnapshot", NEW."routinePromptLength",
      NEW."routineScript", NEW."codeModeActivity", NEW."createdAt", NEW."updatedAt");
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bridge_run_insert BEFORE INSERT ON runs
  FOR EACH ROW EXECUTE FUNCTION bridge_run_instructions();

CREATE FUNCTION mirror_run_instructions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'tasks' THEN
    UPDATE runs SET prompt = NEW.prompt, "routinePromptRaw" = NEW."routinePromptRaw",
      "routinePromptSnapshot" = NEW."routinePromptSnapshot", "routinePromptLength" = NEW."routinePromptLength", "routineScript" = NEW."routineScript",
      "codeModeActivity" = NEW."codeModeActivity"
    WHERE "taskId" = NEW.id AND (prompt, "routineScript", "codeModeActivity")
      IS DISTINCT FROM (NEW.prompt, NEW."routineScript", NEW."codeModeActivity");
  ELSE
    UPDATE tasks SET prompt = NEW.prompt, "routineScript" = NEW."routineScript",
      "codeModeActivity" = NEW."codeModeActivity", status = NEW.status
    WHERE id = NEW."taskId" AND (prompt, "routineScript", "codeModeActivity", status)
      IS DISTINCT FROM (NEW.prompt, NEW."routineScript", NEW."codeModeActivity", NEW.status);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER bridge_task_edit AFTER UPDATE OF prompt, "routineScript", "codeModeActivity" ON tasks
  FOR EACH ROW EXECUTE FUNCTION mirror_run_instructions();
CREATE TRIGGER bridge_run_edit AFTER UPDATE OF prompt, "routineScript", "codeModeActivity", status ON runs
  FOR EACH ROW WHEN (OLD.prompt IS NOT NULL AND
    (NEW.status IN ('completed','failed','cancelled') OR
     (NEW.prompt, NEW."routineScript", NEW."codeModeActivity") IS DISTINCT FROM
     (OLD.prompt, OLD."routineScript", OLD."codeModeActivity")))
  EXECUTE FUNCTION mirror_run_instructions();

CREATE FUNCTION remove_run_task() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM tasks WHERE id = OLD."taskId";
  RETURN NULL;
END $$;
CREATE TRIGGER bridge_run_delete AFTER DELETE ON runs
  FOR EACH ROW EXECUTE FUNCTION remove_run_task();
