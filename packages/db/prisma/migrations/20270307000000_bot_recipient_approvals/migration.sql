ALTER TABLE "user" ADD COLUMN "botEmailOwnerApprovals" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "bot_email_addresses" ADD COLUMN "allowedRecipients" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "external_effects" ADD COLUMN "approvedEmailRecipients" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Mailbox names stay reserved after their bot is deleted. Recipient grants must not.
CREATE FUNCTION clear_detached_mailbox_recipients() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."allowedRecipients" := ARRAY[]::TEXT[];
  RETURN NEW;
END;
$$;

CREATE TRIGGER clear_detached_mailbox_recipients
BEFORE UPDATE OF "botId" ON bot_email_addresses
FOR EACH ROW WHEN (OLD."botId" IS DISTINCT FROM NEW."botId")
EXECUTE FUNCTION clear_detached_mailbox_recipients();
