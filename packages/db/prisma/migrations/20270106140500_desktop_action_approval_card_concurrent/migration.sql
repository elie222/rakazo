-- Keep this as the sole statement so PostgreSQL can build the index while effects are being written.
CREATE UNIQUE INDEX CONCURRENTLY desktop_action_approval_card ON external_effects ("desktopApprovalMessageId")
  WHERE "desktopApprovalMessageId" IS NOT NULL;
