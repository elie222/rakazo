ALTER TABLE "user" ALTER COLUMN "botEmailOwnerApprovals" SET DEFAULT true;

UPDATE "user" u
SET "botEmailOwnerApprovals" = true
WHERE u."botEmailOwnerApprovals" = false
  AND NOT EXISTS (
    SELECT 1
    FROM (
      SELECT se.metadata->>'approvals' AS approvals
      FROM security_events se
      WHERE se."userId" = u.id
        AND se.type = 'bot_email.policy.changed'
        AND se.metadata->>'change' = 'approvals'
      ORDER BY se."createdAt" DESC, se.id DESC
      LIMIT 1
    ) latest
    WHERE latest.approvals = 'false'
  );
