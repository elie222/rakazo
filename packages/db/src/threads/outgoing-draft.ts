import type { OutgoingDraft } from "@rakazo/contracts";
import {
  CATALOG_APPROVAL_TOOL,
  draftBatchEntry,
  emailLine,
  OutgoingDraftValues,
  writeEmailLine,
} from "@rakazo/contracts";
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

function sameAddress(current: unknown, shown: string): boolean {
  return current === shown || emailLine(current) === shown;
}

function reviewedMatches(original: Record<string, unknown>, draft: OutgoingDraft): boolean {
  const values = draft.values;
  const toMissing = values.to === "" && !Object.hasOwn(original, draft.keys.to);
  if (!toMissing && !sameAddress(original[draft.keys.to], values.to)) return false;
  if (values.kind === "email" && draft.keys.subject) {
    const current = original[draft.keys.subject];
    if (current === undefined) {
      if (values.subject !== "") return false;
    } else if (current !== values.subject) return false;
  }
  const bodyOmitted = values.kind === "email" && !Object.hasOwn(original, draft.keys.body);
  if (bodyOmitted) {
    if (values.body !== "") return false;
  } else if (original[draft.keys.body] !== values.body) return false;
  if (values.kind !== "email" || !draft.keys.bcc) return true;
  const shown = values.bcc ?? "";
  const current = original[draft.keys.bcc];
  if (shown === "") return current === undefined || emailLine(current) === "";
  return sameAddress(current, shown);
}

function applyDraft(
  original: Record<string, unknown>,
  draft: OutgoingDraft,
  values: OutgoingDraftValues,
): Record<string, unknown> | undefined {
  if (!reviewedMatches(original, draft)) return undefined;
  if (values.kind === "email" && values.bcc && !draft.keys.bcc) return undefined;
  const bodyWasOmitted = values.kind === "email" && !Object.hasOwn(original, draft.keys.body);
  const updated: Record<string, unknown> = {
    ...original,
    [draft.keys.body]: values.body,
  };
  if (values.to !== "" || Object.hasOwn(original, draft.keys.to))
    updated[draft.keys.to] = writeEmailLine(
      values.to,
      draft.toList ?? "text",
      original[draft.keys.to],
    );
  if (bodyWasOmitted && values.body === "") delete updated[draft.keys.body];
  if (values.kind === "email" && draft.keys.subject) {
    const omitted = !Object.hasOwn(original, draft.keys.subject);
    if (!(omitted && values.subject === "")) updated[draft.keys.subject] = values.subject;
  }
  if (values.kind === "email" && draft.keys.bcc) {
    const line = values.bcc ?? "";
    if (line.trim() === "") delete updated[draft.keys.bcc];
    else
      updated[draft.keys.bcc] = writeEmailLine(
        line,
        draft.bccList ?? "text",
        original[draft.keys.bcc],
      );
  }
  return updated;
}

function draftWasEdited(draft: OutgoingDraft, values: OutgoingDraftValues): boolean {
  if (values.to !== draft.values.to || values.body !== draft.values.body) return true;
  if (values.kind !== "email" || draft.values.kind !== "email") return false;
  return values.subject !== draft.values.subject || (values.bcc ?? "") !== (draft.values.bcc ?? "");
}

/** Marks a wrapped approval so the send can confirm an edited message without putting the flag in the tool arguments. */
function markCardEdited(request: unknown, edited: boolean): unknown {
  if (!edited || !Array.isArray(request) || request.length < 3) return request;
  const wrapper = request[2];
  if (!wrapper || typeof wrapper !== "object" || Array.isArray(wrapper)) return request;
  const copy = [...request];
  copy[2] = { ...(wrapper as Record<string, unknown>), cardEdited: true };
  return copy;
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
  const parsed = DraftAnswer.safeParse(decoded);
  if (!parsed.success || parsed.data.outgoingDraft.kind !== draft.values.kind) return undefined;
  const values = parsed.data.outgoingDraft;
  const confirmEdit = Boolean(draft.refreshConfirmation) && draftWasEdited(draft, values);
  const saved = (request: unknown) => ({
    values,
    request: markCardEdited(request, confirmEdit),
  });
  const edit = (args: Record<string, unknown>): Record<string, unknown> | undefined => {
    const batch = draft.batch;
    const entry = batch ? draftBatchEntry(args, batch) : undefined;
    if (batch && !entry) return undefined;
    const container = entry?.args ?? args;
    const envelope = draft.envelope;
    const original = envelope ? container[envelope] : container;
    if (envelope && (!original || typeof original !== "object" || Array.isArray(original)))
      return undefined;
    const updated = applyDraft(original as Record<string, unknown>, draft, values);
    if (!updated) return undefined;
    const next = envelope ? { ...container, [envelope]: updated } : updated;
    if (!batch || !entry) return next;
    const items = Array.isArray(args[batch.items]) ? [...args[batch.items]] : undefined;
    if (!items) return undefined;
    items[entry.index] = { ...entry.item, [batch.arguments]: next };
    return { ...args, [batch.items]: items };
  };
  const column = { table: "external_effects", column: "request", id: effect.id };
  if (!Array.isArray(effect.request)) {
    const args = readJsonColumn(JsonObject, effect.request, column, "reject");
    const request = edit(args);
    return request ? saved(request) : undefined;
  }
  const bound = BoundRequest.safeParse(effect.request);
  if (bound.success) {
    const [marker, tag, payload] = bound.data;
    const args = edit(payload.args);
    return args ? saved([marker, tag, { ...payload, args }]) : undefined;
  }
  const [marker, tool, wrapper, ...route] = readJsonColumn(
    CatalogRequest,
    effect.request,
    column,
    "reject",
  );
  const args = edit(wrapper.arguments);
  return args ? saved([marker, tool, { ...wrapper, arguments: args }, ...route]) : undefined;
}
