import type { OutgoingDraftDescriptor } from "@rakazo/adapter-kit";

const SEND = /^(send_message|send_mail|send_email|reply|reply_all|reply_message)$/;

const OUTLOOK_SEND: OutgoingDraftDescriptor = {
  kind: "email",
  source: "Outlook",
  keys: { to: "to", subject: "subject", body: "body", bcc: "bcc" },
  recipientAlias: "to_email",
  bodyAlias: "htmlBody",
  bccList: "strings",
};

function outlookHost(endpoint: string | null | undefined): boolean {
  if (!endpoint || !URL.canParse(endpoint)) return false;
  const host = new URL(endpoint).host;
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
  return outlookHost(endpoint) && SEND.test(toolName) ? OUTLOOK_SEND : undefined;
}
