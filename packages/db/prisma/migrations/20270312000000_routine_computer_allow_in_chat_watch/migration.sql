-- Additive: updates the existing trigger so inChat and watch routines can keep "Use my computer" enabled.
-- Safe with the previous release, which still enforces its own checks in application code.
CREATE OR REPLACE FUNCTION clear_routine_computer_prompt_hash() RETURNS trigger
LANGUAGE plpgsql AS $clear$
BEGIN
  IF NEW."computerPromptHash" IS NOT NULL
     AND NEW."computerPromptHash" IS NOT DISTINCT FROM OLD."computerPromptHash"
     AND (NEW.prompt IS DISTINCT FROM OLD.prompt
       OR NEW.name IS DISTINCT FROM OLD.name
       OR NEW."userId" IS DISTINCT FROM OLD."userId"
       OR NEW."botId" IS DISTINCT FROM OLD."botId") THEN
    NEW."computerPromptHash" := NULL;
  END IF;
  RETURN NEW;
END;
$clear$;
