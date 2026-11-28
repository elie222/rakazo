import { z } from "zod";

const oneEmail = z.email().max(254);

/** One address, or several separated by commas. A blank line is only valid for BCC. */
function addressLine(value: string, allowEmpty: boolean): boolean {
  if (value.trim() === "") return allowEmpty;
  return value
    .split(",")
    .every((part) => part.trim().length > 0 && oneEmail.safeParse(part.trim()).success);
}

export const OutgoingDraftValues = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("email"),
      to: z
        .string()
        .max(998)
        .refine((value) => addressLine(value, true)),
      bcc: z
        .string()
        .max(998)
        .refine((value) => addressLine(value, true))
        .optional(),
      subject: z
        .string()
        .max(998)
        .regex(/^[^\r\n]*$/),
      body: z.string().max(16_000),
      /** A reply may take its subject and recipients from the thread. */
      reply: z.literal(true).optional(),
    })
    .refine(({ to, bcc, subject, body, reply }) => {
      const content = subject.trim().length > 0 || body.trim().length > 0;
      const recipient = addressLine(to, false) || addressLine(bcc ?? "", false);
      return reply ? content : recipient && content;
    }),
  z.strictObject({
    kind: z.literal("message"),
    // The connector owns its destination format. A review card takes one bounded, visible line.
    to: z.string().min(1).max(254).regex(/^\S+$/),
    body: z
      .string()
      .max(16_000)
      .refine((body) => body.trim().length > 0),
  }),
]);
export type OutgoingDraftValues = z.infer<typeof OutgoingDraftValues>;

const argumentKey = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/)
  .max(64);

const addressShape = z.enum(["text", "strings", "people"]);

export const OutgoingDraft = z.object({
  source: z.string().min(1).max(80),
  values: OutgoingDraftValues,
  keys: z.object({
    to: argumentKey,
    body: argumentKey,
    subject: argumentKey.optional(),
    bcc: argumentKey.optional(),
  }),
  /** The argument that holds the email fields, when they are nested. */
  envelope: argumentKey.optional(),
  /** How To and BCC are written back. A plain address is text. */
  toList: addressShape.optional(),
  bccList: addressShape.optional(),
  /** An edit must confirm the message again before it can send. */
  refreshConfirmation: z.boolean().optional(),
  /** Who and which message a reply answers, when the send already names them. */
  context: z.string().max(998).optional(),
  batch: z
    .object({
      items: argumentKey,
      action: argumentKey,
      arguments: argumentKey,
      operation: z.string().min(1).max(200),
    })
    .optional(),
});
export type OutgoingDraft = z.infer<typeof OutgoingDraft>;

/** Only a committed card replaces local edits with the server's reviewed values. */
export function outgoingDraftPresentation(
  card: { status?: "pending" | "answered"; answer?: string; expired?: true },
  stored: OutgoingDraftValues,
  edited: OutgoingDraftValues,
  canAnswer: boolean,
  submitted?: string,
) {
  const resolved = card.status === "answered" ? card.answer : undefined;
  const decision = resolved ?? submitted;
  const status = card.expired
    ? "expired"
    : decision === "deny"
      ? "discarded"
      : decision
        ? "approved"
        : canAnswer
          ? "pending"
          : "inactive";
  const shown = card.status === "answered" ? stored : edited;
  return { status, shown, isEmail: shown.kind === "email" };
}

export function outgoingDraftAnswer(values: OutgoingDraftValues): string {
  return JSON.stringify({ outgoingDraft: values });
}

/** Whether the BCC row is on the card, and the address line it shows once sent. */
export function outgoingDraftBccRow(
  keys: { bcc?: string },
  shown: OutgoingDraftValues,
  open: boolean,
): { show: boolean; text: string } {
  const email = shown.kind === "email";
  return {
    show: Boolean(keys.bcc) && email && (open || Boolean(email && shown.bcc)),
    text: email ? (shown.bcc ?? "") : "",
  };
}

/** The owner edited this send on the card. The flag sits beside the tool arguments, not in them. */
export function approvalWasEdited(request: unknown): boolean {
  if (!Array.isArray(request) || request.length < 3) return false;
  const wrapper = request[2];
  return (
    wrapper !== null &&
    typeof wrapper === "object" &&
    !Array.isArray(wrapper) &&
    (wrapper as { cardEdited?: unknown }).cardEdited === true
  );
}

export const CATALOG_APPROVAL_TOOL = "__rakazoCatalogTool";

/** The visible address line for a string, a list of strings, or a list of `{ email }`. */
export function emailLine(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const emails: string[] = [];
  for (const item of value) {
    if (typeof item === "string") emails.push(item);
    else if (
      item &&
      typeof item === "object" &&
      typeof (item as { email?: unknown }).email === "string"
    )
      emails.push((item as { email: string }).email);
    else return undefined;
  }
  return emails.join(", ");
}

export function addressListShape(value: unknown): "text" | "strings" | "people" | undefined {
  if (typeof value === "string") return "text";
  if (!Array.isArray(value)) return undefined;
  return value.some((item) => item && typeof item === "object") ? "people" : "strings";
}

/** Writes a card line back in the shape the connector sent. An unchanged line keeps its names. */
export function writeEmailLine(
  line: string,
  shape: "text" | "strings" | "people" = "text",
  original?: unknown,
): unknown {
  if (emailLine(original) === line) return original;
  const emails = line
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (shape === "people") return emails.map((email) => personFor(email, original));
  if (shape === "strings") return emails;
  return emails.join(", ");
}

function personFor(email: string, original: unknown): unknown {
  if (!Array.isArray(original)) return { email };
  const kept = original.find(
    (item) => item && typeof item === "object" && (item as { email?: unknown }).email === email,
  );
  return kept ?? { email };
}

/**
 * The one email this card reviews. Other actions in the same call are listed on the card and
 * run only if the owner sends.
 */
export function draftBatchEntry(
  args: Record<string, unknown>,
  batch: NonNullable<OutgoingDraft["batch"]>,
) {
  const items = args[batch.items];
  if (!Array.isArray(items) || items.length === 0) return undefined;
  let found:
    | { index: number; item: Record<string, unknown>; args: Record<string, unknown> }
    | undefined;
  for (let index = 0; index < items.length; index += 1) {
    const item = z.record(z.string(), z.unknown()).safeParse(items[index]).data;
    if (!item || item[batch.action] !== batch.operation) continue;
    if (found) return undefined;
    const nested = z.record(z.string(), z.unknown()).safeParse(item[batch.arguments]).data;
    if (!nested) return undefined;
    found = { index, item, args: nested };
  }
  return found;
}
