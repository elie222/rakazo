import type { OutgoingDraftDescriptor } from "@rakazo/adapter-kit";

const NYLAS_SEND: OutgoingDraftDescriptor = {
  kind: "email",
  source: "Email",
  keys: { to: "to", subject: "subject", body: "body", bcc: "bcc" },
  envelope: "message_request",
  passthrough: ["confirmation_hash", "grant_id", "cc", "reply_to_message_id"],
  bccList: "people",
};

const GMAIL_SEND: OutgoingDraftDescriptor = {
  kind: "email",
  source: "Gmail",
  keys: { to: "to", subject: "subject", body: "body", bcc: "bcc" },
  bodyAlias: "htmlBody",
  passthrough: ["cc", "replyThreadId", "replyToMessageId", "draftId", "includeSignature"],
  bccList: "strings",
};

function hostOf(endpoint: string | null | undefined): string {
  if (!endpoint || !URL.canParse(endpoint)) return "";
  return new URL(endpoint).host;
}

function nylasHost(endpoint: string | null | undefined): boolean {
  const host = hostOf(endpoint);
  return host === "nylas.com" || host.endsWith(".nylas.com");
}

function outlookHost(endpoint: string | null | undefined): boolean {
  const host = hostOf(endpoint);
  return (
    host === "graph.microsoft.com" ||
    host === "outlook.office.com" ||
    host.endsWith(".outlook.office.com") ||
    host === "outlook.office365.com" ||
    host.endsWith(".outlook.office365.com")
  );
}

function gmailHost(endpoint: string | null | undefined): boolean {
  const host = hostOf(endpoint);
  return host === "gmailmcp.googleapis.com" || host.endsWith(".gmail.googleapis.com");
}

const SEND_TOOL = /^(send_message|send_mail|send_email|reply|reply_all|reply_message)$/;

/** The editable email card for a send tool this server already knows. */
export function emailOutgoingDraft(
  toolName: string,
  endpoint: string | null | undefined,
): OutgoingDraftDescriptor | undefined {
  if (nylasHost(endpoint) && toolName === "send_message") return NYLAS_SEND;
  if (!SEND_TOOL.test(toolName)) return undefined;
  if (gmailHost(endpoint)) return GMAIL_SEND;
  if (outlookHost(endpoint))
    return {
      kind: "email",
      source: "Outlook",
      keys: { to: "to", subject: "subject", body: "body", bcc: "bcc" },
      recipientAlias: "to_email",
      bodyAlias: "htmlBody",
      bccList: "strings",
    };
  return undefined;
}

/** The hash Nylas returns from confirm_send_message, wherever it nested it. */
export function confirmationHash(result: unknown): string | undefined {
  const found = findHash(result, 0);
  return typeof found === "string" && found.length > 0 && found.length <= 500 ? found : undefined;
}

function findHash(value: unknown, depth: number): unknown {
  if (!value || typeof value !== "object" || depth > 4) return undefined;
  if (!Array.isArray(value)) {
    const hash = (value as { confirmation_hash?: unknown }).confirmation_hash;
    if (typeof hash === "string") return hash;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (
        item &&
        typeof item === "object" &&
        (item as { type?: unknown }).type === "text" &&
        typeof (item as { text?: unknown }).text === "string"
      ) {
        try {
          const hash = findHash(JSON.parse((item as { text: string }).text), depth + 1);
          if (typeof hash === "string") return hash;
        } catch {
          // The text block is not the confirmation payload.
        }
      }
      const hash = findHash(item, depth + 1);
      if (typeof hash === "string") return hash;
    }
    return undefined;
  }
  for (const nested of Object.values(value)) {
    const hash = findHash(nested, depth + 1);
    if (typeof hash === "string") return hash;
  }
  return undefined;
}

/**
 * Nylas binds confirmation_hash to the exact message. After the owner edits the card, confirm
 * again so the send uses the message they just approved.
 */
export async function withFreshNylasHash(
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>,
  endpoint: string | null | undefined,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (toolName !== "send_message" || !nylasHost(endpoint)) return args;
  const message = args.message_request;
  if (!message || typeof message !== "object" || Array.isArray(message)) return args;
  try {
    const result = await call("confirm_send_message", {
      message_request: message,
      ...(typeof args.grant_id === "string" ? { grant_id: args.grant_id } : {}),
    });
    const hash = confirmationHash(result);
    return hash ? { ...args, confirmation_hash: hash } : args;
  } catch {
    return args;
  }
}
