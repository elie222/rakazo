-- deferred
BEGIN;
DROP TRIGGER project_ai_decision ON ai_data_decisions;
DROP FUNCTION project_ai_decision();
DROP TABLE ai_data_consents, ai_data_declines;
DROP FUNCTION import_ai_decision();
DROP FUNCTION lock_legacy_ai_member();
COMMIT;
