-- These columns have only ever held plaintext. Match inertPlaintext before
-- readers start treating an rkz1 header as authenticated ciphertext.
UPDATE messaging_outbound SET body = chr(8203) || body
WHERE body ~ '^rkz1:[^:]+:';

UPDATE external_messages SET
  content = CASE WHEN content ~ '^rkz1:[^:]+:' THEN chr(8203) || content ELSE content END,
  "batchContext" = CASE WHEN "batchContext" ~ '^rkz1:[^:]+:' THEN chr(8203) || "batchContext" ELSE "batchContext" END,
  "engagementReason" = CASE WHEN "engagementReason" ~ '^rkz1:[^:]+:' THEN chr(8203) || "engagementReason" ELSE "engagementReason" END
WHERE content ~ '^rkz1:[^:]+:' OR "batchContext" ~ '^rkz1:[^:]+:' OR "engagementReason" ~ '^rkz1:[^:]+:';
