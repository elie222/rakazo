import type { OutgoingDraftDescriptor } from "@rakazo/adapter-kit";
import { MAIL_SEND_TOOL, mailEndpointHost } from "../../../integrations/mail-send.js";

const GMAIL_SEND: OutgoingDraftDescriptor = {
  kind: "email",
  source: "Gmail",
  keys: { to: "to", subject: "subject", body: "body", bcc: "bcc" },
  bodyAlias: "htmlBody",
  passthrough: ["cc", "replyThreadId", "replyToMessageId", "draftId", "includeSignature"],
  bccList: "strings",
};

function gmailHost(endpoint: string | null | undefined): boolean {
  const host = mailEndpointHost(endpoint);
  return host === "gmailmcp.googleapis.com" || host.endsWith(".gmail.googleapis.com");
}

/** The email card for a Gmail send this server already knows. */
export function gmailOutgoingDraft(
  toolName: string,
  endpoint: string | null | undefined,
): OutgoingDraftDescriptor | undefined {
  if (!gmailHost(endpoint) || !MAIL_SEND_TOOL.test(toolName)) return undefined;
  return /^reply(?:_all|_message)?$/.test(toolName)
    ? { ...GMAIL_SEND, reply: true, replyContext: { id: "replyThreadId" } }
    : GMAIL_SEND;
}
