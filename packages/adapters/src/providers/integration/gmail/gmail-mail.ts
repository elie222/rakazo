import type { OutgoingDraftDescriptor } from "@rakazo/adapter-kit";

const SEND = /^(send_message|send_mail|send_email|reply|reply_all|reply_message)$/;

const GMAIL_SEND: OutgoingDraftDescriptor = {
  kind: "email",
  source: "Gmail",
  keys: { to: "to", subject: "subject", body: "body", bcc: "bcc" },
  bodyAlias: "htmlBody",
  passthrough: ["cc", "replyThreadId", "replyToMessageId", "draftId", "includeSignature"],
  bccList: "strings",
};

function gmailHost(endpoint: string | null | undefined): boolean {
  if (!endpoint || !URL.canParse(endpoint)) return false;
  const host = new URL(endpoint).host;
  return host === "gmailmcp.googleapis.com" || host.endsWith(".gmail.googleapis.com");
}

/** The email card for a Gmail send this server already knows. */
export function gmailOutgoingDraft(
  toolName: string,
  endpoint: string | null | undefined,
): OutgoingDraftDescriptor | undefined {
  return gmailHost(endpoint) && SEND.test(toolName) ? GMAIL_SEND : undefined;
}
