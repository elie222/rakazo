import type { OutgoingDraft } from "@rakazo/contracts";
import {
  CATALOG_APPROVAL_TOOL,
  draftBatchEntry,
  isValidOutgoingDraftValues,
  OutgoingDraftValues,
  parseEmailAddressList,
  parseOptionalEmailAddressList,
} from "@rakazo/contracts";
import { z } from "zod";
import { JsonObject, readJsonColumn } from "../database/json-column.js";

const DraftAnswer = z.strictObject({
  outgoingDraft: OutgoingDraftValues,
  always: z.literal(true).optional(),
});
const CatalogRequest = z
  .tuple(
    [
      z.literal(CATALOG_APPROVAL_TOOL),
      z.string().endsWith("_execute_tool"),
      z.looseObject({ arguments: JsonObject }),
    ],
    z.json(),
  )
  .refine((request) => request.length <= 4);
const BoundRequest = z.tuple([
  z.literal(CATALOG_APPROVAL_TOOL),
  z.literal("direct"),
  z.looseObject({ route: JsonObject, args: JsonObject }),
]);

/** Whether an outgoing-draft answer also asks to allow its recipients for the bot. */
export function outgoingDraftAnswerWantsAlways(answer: string): boolean {
  if (!answer.startsWith("{")) return false;
  try {
    return DraftAnswer.safeParse(JSON.parse(answer)).data?.always === true;
  } catch {
    return false;
  }
}

export function outgoingDraftEmailRecipients(values: OutgoingDraftValues): string[] | undefined {
  if (values.kind !== "email") return undefined;
  return [
    ...(parseEmailAddressList(values.to) ?? []),
    ...(parseOptionalEmailAddressList(values.cc) ?? []),
    ...(parseOptionalEmailAddressList(values.bcc) ?? []),
  ];
}

export function approvedSendEmailRecipients(
  effect: { kind: string },
  decided: "approved" | "denied",
  editedDraft: { values: OutgoingDraftValues } | undefined,
  ask: { emailRecipients?: string[] },
): string[] | undefined {
  if (effect.kind !== "send_email" || decided !== "approved") return undefined;
  const list =
    (editedDraft && outgoingDraftEmailRecipients(editedDraft.values)) ?? ask.emailRecipients;
  return list?.length ? list : undefined;
}

export function parseEditedInstructionsAnswer(
  answer: string,
  maxLength: number,
): string | null | undefined {
  if (!answer.startsWith("{")) return undefined;
  try {
    const edited = JSON.parse(answer);
    if (
      typeof edited.instructions !== "string" ||
      edited.instructions.length > maxLength ||
      Object.keys(edited).length !== 1
    )
      return null;
    return edited.instructions;
  } catch {
    return null;
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function recipientListMatches(original: unknown, omitted: boolean, shown: string | undefined) {
  const expected = shown ?? "";
  if (omitted) return expected === "";
  if (typeof original === "string") return original === expected;
  if (isStringArray(original)) return original.join(", ") === expected;
  return false;
}

function writeRecipientField(
  updated: Record<string, unknown>,
  original: Record<string, unknown>,
  key: string,
  list: string[],
  omitted: boolean,
) {
  const wasArray = Array.isArray(original[key]);
  if (list.length === 0) {
    if (omitted) delete updated[key];
    else if (wasArray) updated[key] = [];
    else updated[key] = "";
    return;
  }
  updated[key] = wasArray || omitted || list.length > 1 ? list : list[0];
}

function normalizedDraftValues(values: OutgoingDraftValues): OutgoingDraftValues {
  if (values.kind !== "email") return values;
  const to = parseEmailAddressList(values.to)?.join(", ") ?? values.to;
  const cc = parseOptionalEmailAddressList(values.cc)?.join(", ");
  const bcc = parseOptionalEmailAddressList(values.bcc)?.join(", ");
  return {
    kind: "email",
    to,
    ...(cc ? { cc } : {}),
    ...(bcc ? { bcc } : {}),
    subject: values.subject,
    body: values.body,
  };
}

export function editOutgoingDraft(
  effect: { id: string; request: unknown },
  draft: OutgoingDraft,
  answer: string,
) {
  let decoded: unknown;
  try {
    decoded = JSON.parse(answer);
  } catch {
    return undefined;
  }
  const answered = DraftAnswer.safeParse(decoded).data?.outgoingDraft;
  if (!answered || answered.kind !== draft.values.kind) return undefined;
  if (!isValidOutgoingDraftValues(draft, answered)) return undefined;
  // The card edits a post's words, never which post it answers.
  const rawValues = answered.kind === "post" ? { ...draft.values, body: answered.body } : answered;
  const values = normalizedDraftValues(rawValues);

  const edit = (args: Record<string, unknown>): Record<string, unknown> | undefined => {
    const batch = draft.batch;
    const entry = batch ? draftBatchEntry(args, batch) : undefined;
    if (batch && !entry) return undefined;
    const original = entry?.args ?? args;
    const { keys } = draft;
    const updated: Record<string, unknown> = { ...original };

    if (values.kind === "email" && draft.values.kind === "email") {
      const toKey = keys.to;
      if (!toKey) return undefined;
      if (!recipientListMatches(original[toKey], !Object.hasOwn(original, toKey), draft.values.to))
        return undefined;
      const editedTo = parseEmailAddressList(values.to);
      if (!editedTo) return undefined;
      writeRecipientField(updated, original, toKey, editedTo, !Object.hasOwn(original, toKey));

      if (keys.cc) {
        const ccOmitted = !Object.hasOwn(original, keys.cc);
        if (!recipientListMatches(original[keys.cc], ccOmitted, draft.values.cc)) return undefined;
        const editedCc = parseOptionalEmailAddressList(values.cc);
        if (!editedCc) return undefined;
        writeRecipientField(updated, original, keys.cc, editedCc, ccOmitted);
      }

      if (keys.bcc) {
        const bccOmitted = !Object.hasOwn(original, keys.bcc);
        if (!recipientListMatches(original[keys.bcc], bccOmitted, draft.values.bcc))
          return undefined;
        const editedBcc = parseOptionalEmailAddressList(values.bcc);
        if (!editedBcc) return undefined;
        writeRecipientField(updated, original, keys.bcc, editedBcc, bccOmitted);
      }

      if (keys.subject) {
        const subjectOmitted = !Object.hasOwn(original, keys.subject);
        if (!subjectOmitted && original[keys.subject] !== draft.values.subject) return undefined;
        if (subjectOmitted && values.subject === draft.values.subject) delete updated[keys.subject];
        else updated[keys.subject] = values.subject;
      }

      const bodyOmitted = !Object.hasOwn(original, keys.body);
      if (bodyOmitted ? draft.values.body !== "" : original[keys.body] !== draft.values.body)
        return undefined;
      if (bodyOmitted && values.body === "") delete updated[keys.body];
      else updated[keys.body] = values.body;
    } else if (values.kind === "message" && draft.values.kind === "message") {
      if (!keys.to) return undefined;
      if (original[keys.to] !== draft.values.to || original[keys.body] !== draft.values.body)
        return undefined;
      updated[keys.to] = values.to;
      updated[keys.body] = values.body;
    } else if (values.kind === "post" && draft.values.kind === "post") {
      if (original[keys.body] !== draft.values.body) return undefined;
      if (keys.replyTo && original[keys.replyTo] !== draft.values.replyTo) return undefined;
      updated[keys.body] = values.body;
    } else {
      return undefined;
    }

    return batch && entry
      ? { ...args, [batch.items]: [{ ...entry.item, [batch.arguments]: updated }] }
      : updated;
  };
  const column = { table: "external_effects", column: "request", id: effect.id };
  if (!Array.isArray(effect.request)) {
    const args = readJsonColumn(JsonObject, effect.request, column, "reject");
    const request = edit(args);
    return request ? { values, request } : undefined;
  }
  const bound = BoundRequest.safeParse(effect.request);
  if (bound.success) {
    const [marker, tag, payload] = bound.data;
    const args = edit(payload.args);
    return args ? { values, request: [marker, tag, { ...payload, args }] } : undefined;
  }
  const [marker, tool, wrapper, ...route] = readJsonColumn(
    CatalogRequest,
    effect.request,
    column,
    "reject",
  );
  const args = edit(wrapper.arguments);
  return args
    ? { values, request: [marker, tool, { ...wrapper, arguments: args }, ...route] }
    : undefined;
}
