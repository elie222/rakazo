-- Row-level security for Space-owned tables every query already reaches in its own Space's
-- tenant context or as system, so the previous release keeps working beside this one.
DO $$
DECLARE
  protected text;
BEGIN
  FOREACH protected IN ARRAY ARRAY[
    'agent_homes', 'space_model_preferences', 'browser_profiles', 'notification_preferences',
    'action_auto_review_preferences', 'ai_data_consents', 'ai_data_declines',
    'space_memory_configs', 'bot_sections', 'chat_groups', 'bot_deletions', 'cloud_agents'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', protected);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING ("spaceId" = NULLIF(current_setting(''app.space_id'', true), ''''))',
      protected || '_tenant', protected);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING ((SELECT app_rls_bypass()))',
      protected || '_system', protected);
  END LOOP;
END $$;
