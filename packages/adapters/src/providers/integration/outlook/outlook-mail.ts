import type { OutgoingDraftDescriptor } from "@rakazo/adapter-kit";
import { MAIL_SEND_TOOL, mailEndpointHost } from "../../../integrations/mail-send.js";

const OUTLOOK_SEND: OutgoingDraftDescriptor = {
  kind: "email",
  source: "Outlook",
  keys: { to: "to", subject: "subject", body: "body", bcc: "bcc" },
  recipientAlias: "to_email",
  bodyAlias: "htmlBody",
  bccList: "strings",
};

function outlookHost(endpoint: string | null | undefined): boolean {
  const host = mailEndpointHost(endpoint);
  return (
    host === "graph.microsoft.com" ||
    host === "outlook.office.com" ||
    host.endsWith(".outlook.office.com") ||
    host === "outlook.office365.com" ||
    host.endsWith(".outlook.office365.com")
  );
}

/** The email card for an Outlook send this server already knows. */
export function outlookOutgoingDraft(
  toolName: string,
  endpoint: string | null | undefined,
): OutgoingDraftDescriptor | undefined {
  if (!outlookHost(endpoint) || !MAIL_SEND_TOOL.test(toolName)) return undefined;
  return /^reply(?:_all|_message)?$/.test(toolName)
    ? { ...OUTLOOK_SEND, reply: true, replyContext: { id: "replyToMessageId" } }
    : OUTLOOK_SEND;
}
