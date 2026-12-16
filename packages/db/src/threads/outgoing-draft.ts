import type { OutgoingDraft } from "@rakazo/contracts";
import { CATALOG_APPROVAL_TOOL, draftBatchEntry, OutgoingDraftValues } from "@rakazo/contracts";
import { z } from "zod";
import { JsonObject, readJsonColumn } from "../database/json-column.js";

const DraftAnswer = z.strictObject({ outgoingDraft: OutgoingDraftValues });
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

function fieldValues(draft: OutgoingDraft, values: OutgoingDraftValues) {
  const { keys } = draft;
  return {
    ...(keys.to && values.kind !== "post" ? { [keys.to]: values.to } : {}),
    [keys.body]: values.body,
    ...(keys.subject && values.kind === "email" ? { [keys.subject]: values.subject } : {}),
    ...(keys.replyTo && values.kind === "post" ? { [keys.replyTo]: values.replyTo } : {}),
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
  // The card edits a post's words, never which post it answers.
  const values = answered.kind === "post" ? { ...draft.values, body: answered.body } : answered;
  const fields = fieldValues(draft, draft.values);
  const edited = fieldValues(draft, values);
  const edit = (args: Record<string, unknown>): Record<string, unknown> | undefined => {
    const batch = draft.batch;
    const entry = batch ? draftBatchEntry(args, batch) : undefined;
    if (batch && !entry) return undefined;
    const original = entry?.args ?? args;
    const toKey = draft.keys.to;
    const toWasArray =
      values.kind === "email" &&
      Boolean(toKey) &&
      Array.isArray(original[toKey!]) &&
      (original[toKey!] as unknown[]).length === 1 &&
      typeof (original[toKey!] as unknown[])[0] === "string";
    const bodyWasOmitted = values.kind === "email" && !Object.hasOwn(original, draft.keys.body);
    const subjectWasOmitted =
      values.kind === "email" &&
      Boolean(draft.keys.subject) &&
      !Object.hasOwn(original, draft.keys.subject!);
    if (
      !Object.entries(fields).every(([key, value]) => {
        if (key === toKey && toWasArray) return (original[key] as string[])[0] === value;
        if (key === draft.keys.body && bodyWasOmitted) return value === "";
        if (key === draft.keys.subject && subjectWasOmitted) return value === "";
        return original[key] === value;
      })
    )
      return undefined;
    const updated: Record<string, unknown> = { ...original, ...edited };
    if (toKey && toWasArray) updated[toKey] = [edited[toKey]];
    if (bodyWasOmitted && values.body === "") delete updated[draft.keys.body];
    if (draft.keys.subject && subjectWasOmitted && values.kind === "email" && values.subject === "")
      delete updated[draft.keys.subject];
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
