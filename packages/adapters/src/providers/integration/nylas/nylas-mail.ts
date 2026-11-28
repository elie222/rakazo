import type { OutgoingDraftDescriptor } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";

const NYLAS_SEND: OutgoingDraftDescriptor = {
  kind: "email",
  source: "Email",
  keys: { to: "to", subject: "subject", body: "body", bcc: "bcc" },
  envelope: "message_request",
  passthrough: ["confirmation_hash", "grant_id", "cc", "reply_to_message_id"],
  bccList: "people",
  refreshConfirmation: true,
  replyContext: { id: "reply_to_message_id" },
};

function nylasHost(endpoint: string | null | undefined): boolean {
  if (!endpoint || !URL.canParse(endpoint)) return false;
  const host = new URL(endpoint).host;
  return host === "nylas.com" || host.endsWith(".nylas.com");
}

/** The email card for a Nylas send. An edit has to be confirmed again before it can send. */
export function nylasOutgoingDraft(
  toolName: string,
  endpoint: string | null | undefined,
): OutgoingDraftDescriptor | undefined {
  return nylasHost(endpoint) && toolName === "send_message" ? NYLAS_SEND : undefined;
}

/** The hash confirm_send_message returns, wherever it nested it. */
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

const CONFIRM_FAILED = "could not confirm the edited message";

/**
 * Confirms an edited message again and fails the send when that confirmation does not return a
 * usable hash. An unedited send keeps the confirmation it already has.
 */
export async function refreshEditedConfirmation(
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>,
  endpoint: string | null | undefined,
  toolName: string,
  args: Record<string, unknown>,
  edited: boolean,
): Promise<Record<string, unknown>> {
  if (!edited || toolName !== "send_message" || !nylasHost(endpoint)) return args;
  const message = args.message_request;
  if (!message || typeof message !== "object" || Array.isArray(message)) return args;
  try {
    const result = await call("confirm_send_message", {
      message_request: message,
      ...(typeof args.grant_id === "string" ? { grant_id: args.grant_id } : {}),
    });
    if (result && typeof result === "object" && (result as { isError?: unknown }).isError === true)
      throw new Error(CONFIRM_FAILED);
    const hash = confirmationHash(result);
    if (!hash) throw new Error(CONFIRM_FAILED);
    return { ...args, confirmation_hash: hash };
  } catch (error) {
    getLogger().error(CONFIRM_FAILED, error);
    if (error instanceof Error && error.message === CONFIRM_FAILED) throw error;
    throw new Error(CONFIRM_FAILED, { cause: error });
  }
}
