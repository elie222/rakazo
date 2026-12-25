ALTER TABLE "routines" ADD COLUMN "subscriptions" JSONB NOT NULL DEFAULT '[]'::jsonb;

-- Backfill canonical subscriptions from legacy per-source columns and eventFilters.
UPDATE "routines"
SET "subscriptions" = (
  CASE
    WHEN "webhookEnabled" THEN jsonb_build_array(
      jsonb_strip_nulls(
        jsonb_build_object(
          'kind', 'webhook',
          'contains', NULLIF("eventFilters" -> 'webhook' -> 'contains', '[]'::jsonb),
          'where', NULLIF("eventFilters" -> 'webhook' -> 'where', '{}'::jsonb)
        )
      )
    )
    ELSE '[]'::jsonb
  END
  ||
  CASE
    WHEN "githubEnabled" THEN jsonb_build_array(
      jsonb_strip_nulls(
        jsonb_build_object(
          'kind', 'git',
          'contains', NULLIF("eventFilters" -> 'git' -> 'contains', '[]'::jsonb),
          'where', NULLIF("eventFilters" -> 'git' -> 'where', '{}'::jsonb)
        )
      )
    )
    ELSE '[]'::jsonb
  END
  ||
  CASE
    WHEN "emailSenders" IN ('owner', 'domain') THEN jsonb_build_array(
      jsonb_strip_nulls(
        jsonb_build_object(
          'kind', 'email',
          'senders', to_jsonb("emailSenders"),
          'contains', NULLIF("eventFilters" -> 'email' -> 'contains', '[]'::jsonb),
          'where', NULLIF("eventFilters" -> 'email' -> 'where', '{}'::jsonb)
        )
      )
    )
    ELSE '[]'::jsonb
  END
  ||
  CASE
    WHEN "messageProvider" IS NOT NULL THEN jsonb_build_array(
      jsonb_strip_nulls(
        jsonb_build_object(
          'kind', 'chat',
          'provider', to_jsonb("messageProvider"),
          'contains', NULLIF("eventFilters" -> 'chat' -> 'contains', '[]'::jsonb),
          'where', NULLIF("eventFilters" -> 'chat' -> 'where', '{}'::jsonb)
        )
      )
    )
    ELSE '[]'::jsonb
  END
)
WHERE "webhookEnabled"
   OR "githubEnabled"
   OR "emailSenders" IN ('owner', 'domain')
   OR "messageProvider" IS NOT NULL;
