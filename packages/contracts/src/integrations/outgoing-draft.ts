import { z } from "zod";

const SingleEmail = z.email().max(254);
const MAX_EMAIL_RECIPIENTS = 50;

export function parseEmailAddressList(value: string): string[] | undefined {
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length === 0 || parts.length > MAX_EMAIL_RECIPIENTS) return undefined;
  const valid: string[] = [];
  for (const part of parts) {
    const parsed = SingleEmail.safeParse(part);
    if (!parsed.success) return undefined;
    valid.push(parsed.data);
  }
  return valid;
}

export function parseOptionalEmailAddressList(value: string | undefined): string[] | undefined {
  if (value === undefined || value.trim() === "") return [];
  return parseEmailAddressList(value);
}

export const OutgoingDraftValues = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("email"),
      to: z
        .string()
        .max(4_000)
        .refine((value) => parseEmailAddressList(value) !== undefined),
      cc: z
        .string()
        .max(4_000)
        .refine((value) => parseOptionalEmailAddressList(value) !== undefined)
        .optional(),
      bcc: z
        .string()
        .max(4_000)
        .refine((value) => parseOptionalEmailAddressList(value) !== undefined)
        .optional(),
      subject: z
        .string()
        .max(998)
        .regex(/^[^\r\n]*$/),
      body: z.string().max(16_000),
    })
    .refine(({ subject, body }) => subject.trim().length > 0 || body.trim().length > 0),
  z.strictObject({
    kind: z.literal("message"),
    // The connector owns its destination format. A review card takes one bounded, visible line.
    to: z.string().min(1).max(254).regex(/^\S+$/),
    body: z
      .string()
      .max(16_000)
      .refine((body) => body.trim().length > 0),
  }),
  z.strictObject({
    kind: z.literal("post"),
    // A public post has no recipient. A reply keeps the post it answers, which the card never edits.
    replyTo: z.string().min(1).max(254).regex(/^\S+$/).optional(),
    body: z
      .string()
      .max(16_000)
      .refine((body) => body.trim().length > 0),
  }),
]);
export type OutgoingDraftValues = z.infer<typeof OutgoingDraftValues>;

const argumentKey = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/)
  .max(64);

export const OutgoingDraft = z.object({
  source: z.string().min(1).max(80),
  values: OutgoingDraftValues,
  keys: z.object({
    to: argumentKey.optional(),
    cc: argumentKey.optional(),
    bcc: argumentKey.optional(),
    body: argumentKey,
    subject: argumentKey.optional(),
    replyTo: argumentKey.optional(),
  }),
  /** True when the underlying tool only accepts a single address in `keys.to`. */
  singleRecipient: z.literal(true).optional(),
  /** True when the tool always answers the chat it is in, so the card shows `to` as it is. */
  fixedRecipient: z.literal(true).optional(),
  /** Extra sender limits enforced by clients and the server before approving. */
  limits: z
    .object({
      requireBody: z.literal(true).optional(),
      maxSubjectLength: z.number().int().positive().max(998).optional(),
      maxRecipients: z.number().int().positive().max(MAX_EMAIL_RECIPIENTS).optional(),
    })
    .optional(),
  // The post a reply answers, so the person can read it before approving a public reply.
  replyLink: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .optional(),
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

function recipient(values: OutgoingDraftValues): string | undefined {
  return values.kind === "post" ? undefined : values.to;
}

export function isValidOutgoingDraftValues(
  draft: Pick<OutgoingDraft, "values" | "keys" | "singleRecipient" | "fixedRecipient" | "limits">,
  values: OutgoingDraftValues,
): boolean {
  if (!OutgoingDraftValues.safeParse(values).success) return false;
  if (draft.fixedRecipient && recipient(values) !== recipient(draft.values)) return false;
  if (values.kind === "email") {
    const to = parseEmailAddressList(values.to);
    const cc = parseOptionalEmailAddressList(values.cc);
    const bcc = parseOptionalEmailAddressList(values.bcc);
    if (!to || !cc || !bcc) return false;
    if (draft.singleRecipient && to.length !== 1) return false;
    if (values.cc !== undefined && !draft.keys.cc) return false;
    if (values.bcc !== undefined && !draft.keys.bcc) return false;
    const limits = draft.limits;
    if (limits?.requireBody && values.body.trim().length === 0) return false;
    if (
      limits?.maxSubjectLength !== undefined &&
      values.subject.trim().length > limits.maxSubjectLength
    )
      return false;
    if (
      limits?.maxRecipients !== undefined &&
      to.length + cc.length + bcc.length > limits.maxRecipients
    )
      return false;
  }
  return true;
}

/** Only a committed card replaces local edits with the server's reviewed values. */
export function outgoingDraftPresentation(
  card: {
    status?: "pending" | "answered";
    answer?: string;
    expired?: true;
    actions?: readonly { id: string }[];
  },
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
  const open = status === "pending";
  const shown = card.status === "answered" ? stored : edited;
  const isPost = shown.kind === "post";
  const showCc =
    shown.kind === "email" &&
    (open ? edited.kind === "email" && edited.cc !== undefined : Boolean(shown.cc));
  const showBcc =
    shown.kind === "email" &&
    (open ? edited.kind === "email" && edited.bcc !== undefined : Boolean(shown.bcc));
  return {
    status,
    open,
    shown,
    isEmail: shown.kind === "email",
    isPost,
    isReply: isPost && Boolean(shown.replyTo),
    showCc,
    showBcc,
    hasAlways: Boolean(card.actions?.some((action) => action.id === "always")),
  };
}

export function outgoingDraftAnswer(
  values: OutgoingDraftValues,
  options?: { always?: boolean },
): string {
  return JSON.stringify(
    options?.always ? { outgoingDraft: values, always: true } : { outgoingDraft: values },
  );
}

export const CATALOG_APPROVAL_TOOL = "__rakazoCatalogTool";

export function draftBatchEntry(
  args: Record<string, unknown>,
  batch: NonNullable<OutgoingDraft["batch"]>,
) {
  const items = args[batch.items];
  if (!Array.isArray(items) || items.length !== 1) return undefined;
  const item = z.record(z.string(), z.unknown()).safeParse(items[0]).data;
  if (!item || item[batch.action] !== batch.operation) return undefined;
  const nested = z.record(z.string(), z.unknown()).safeParse(item[batch.arguments]).data;
  return nested ? { item, args: nested } : undefined;
}
