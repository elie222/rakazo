import { createHash } from "node:crypto";
import type { RoutineEventFilter, RoutineWatchState } from "@rakazo/contracts";
import { eventPassesFilter, jsonRoutineEvent, redactSecrets } from "@rakazo/core";
import { RoutineWatchError } from "./routine-watch-errors.js";

/** Above this, a watch keeps only the fingerprint and reports a count. */
export const MAX_TRACKED_ENTRIES = 2_000;
const MAX_LISTED = 20;

export type Reading = {
  fingerprint: string;
  entries?: Record<string, string>;
  /** Shown when the reading differs from the last one. */
  detail: string | null;
  /** Hidden from a change description, which can name items from the last reading. */
  secrets?: readonly string[];
  /** Each tracked item as read, with its tracked fields, for a condition; never stored. */
  items?: Record<string, { fields: string; record: unknown }[]>;
};

/** What a check records when something changed but did not fit the routine's description. */
export const NO_FITTING_CHANGE = "Nothing that changed fits the description.";

/** What a check records when something changed but nothing the condition asks for. */
export const NO_MATCHING_ITEM = "No new or updated item matched the condition.";

/**
 * Pure: decides baseline / unchanged / changed and describes the change. With a condition, a
 * change counts only when a new or updated item passes it; removed items never do. One that none
 * passes is recorded as unchanged with what was seen, so the same change is not judged again.
 * `changes` are the items that passed, whole.
 */
export function compareReading(
  previous: RoutineWatchState | null,
  reading: Reading,
  now: Date,
  filter?: RoutineEventFilter,
): { changed: boolean; state: RoutineWatchState; changes?: unknown[] } {
  const base = {
    checkedAt: now.toISOString(),
    fingerprint: reading.fingerprint,
    ...(reading.entries ? { entries: reading.entries } : {}),
  };
  if (filter && (!reading.entries || !reading.items)) {
    return {
      changed: false,
      state: {
        ...base,
        outcome: "unchanged",
        detail: "Too many watched items to check the condition.",
      },
    };
  }
  // A first check, or the first good one after a failure, only records where things stand.
  if (!previous?.fingerprint || (filter && !previous.entries)) {
    return { changed: false, state: { ...base, outcome: "baseline", detail: null } };
  }
  if (previous.fingerprint === reading.fingerprint) {
    return { changed: false, state: { ...base, outcome: "unchanged", detail: null } };
  }
  let before = previous.entries;
  let after = reading.entries;
  let changes: unknown[] | undefined;
  if (filter && before && after && reading.items) {
    const was = before;
    const items = reading.items;
    const changed = Object.entries(after).filter(
      ([id, signature]) => !Object.hasOwn(was, id) || itemFields(was[id]) !== itemFields(signature),
    );
    const passed = changed.map(([id]) => ({
      id,
      records: newRecords(Object.hasOwn(was, id) ? was[id] : undefined, items[id] ?? []).filter(
        (record) => eventPassesFilter(filter, jsonRoutineEvent(record)),
      ),
    }));
    const matched = new Set(passed.flatMap(({ id, records }) => (records.length ? [id] : [])));
    if (matched.size === 0) {
      return { changed: false, state: { ...base, outcome: "unchanged", detail: NO_MATCHING_ITEM } };
    }
    const only = (entries: Record<string, string>) =>
      Object.fromEntries(Object.entries(entries).filter(([id]) => matched.has(id)));
    before = only(before);
    after = only(after);
    changes = passed.flatMap(({ records }) => records);
  }
  const detail =
    after && before
      ? redactSecrets(describeEntryChanges(before, after), reading.secrets ?? [])
      : reading.detail;
  return {
    changed: true,
    state: { ...base, outcome: "changed", detail },
    ...(changes ? { changes } : {}),
  };
}

/**
 * The records sharing an id whose tracked fields the last reading did not have, so an unchanged
 * duplicate of a changed item is never what passes a condition.
 */
function newRecords(
  previous: string | undefined,
  records: readonly { fields: string; record: unknown }[],
): unknown[] {
  const left = previous?.startsWith(ITEM_SIGNATURE) ? trackedFields(previous) : [];
  return records.flatMap(({ fields, record }) => {
    const at = left.indexOf(fields);
    if (at === -1) return [record];
    left.splice(at, 1);
    return [];
  });
}

export function describeEntryChanges(
  before: Record<string, string>,
  after: Record<string, string>,
): string {
  const items = [...Object.values(before), ...Object.values(after)].some((signature) =>
    signature.startsWith(ITEM_SIGNATURE),
  );
  // Files are named by path; tracked items by the title saved in their signature.
  const name = (key: string, signature: string | undefined) =>
    items ? (itemTitle(signature) ?? key) : key;
  const added: string[] = [];
  const edited: string[] = [];
  const removed: string[] = [];
  for (const [key, signature] of Object.entries(after)) {
    if (!Object.hasOwn(before, key)) added.push(name(key, signature));
    else if (itemFields(before[key]) !== itemFields(signature)) edited.push(name(key, signature));
  }
  for (const key of Object.keys(before))
    if (!Object.hasOwn(after, key)) removed.push(name(key, before[key]));
  const lines: string[] = [];
  const list = (label: string, names: string[]) => {
    if (!names.length) return;
    const shown = names.sort().slice(0, MAX_LISTED);
    const more = names.length - shown.length;
    lines.push(`${label}: ${shown.join(", ")}${more > 0 ? ` (and ${more} more)` : ""}`);
  };
  list("New", added);
  list(items ? "Updated" : "Edited", edited);
  list(items ? "Gone" : "Removed", removed);
  return lines.join("\n") || (items ? "The watched items changed." : "The watched files changed.");
}

/** Marks an item signature, so a note can name items by title rather than identity. */
const ITEM_SIGNATURE = "item:";
const TITLE_FIELDS = ["name", "title", "subject", "summary", "filename", "snippet"];

function itemTitle(signature: string | undefined): string | null {
  if (!signature?.startsWith(ITEM_SIGNATURE)) return null;
  try {
    const { title } = JSON.parse(signature.slice(ITEM_SIGNATURE.length)) as { title?: unknown };
    return typeof title === "string" && title ? title : null;
  } catch {
    return null;
  }
}

/** Titles are display details, never implicit tracked fields. */
function itemFields(signature: string | undefined): string | undefined {
  if (!signature?.startsWith(ITEM_SIGNATURE)) return signature;
  return stableStringify(trackedFields(signature));
}

function trackedFields(signature: string): string[] {
  const error = "The previous watch reading is invalid.";
  try {
    const entry = JSON.parse(signature.slice(ITEM_SIGNATURE.length)) as { fields?: unknown } | null;
    if (Array.isArray(entry?.fields) && entry.fields.every((field) => typeof field === "string")) {
      return entry.fields;
    }
  } catch (cause) {
    throw new RoutineWatchError(error, { cause });
  }
  throw new RoutineWatchError(error);
}

/**
 * The items in a JSON result, compared by the tracked fields only. Every object
 * anywhere in the result that carries the first field is an item; that field
 * is its identity, and the rest decide whether it was updated.
 */
export function readItems(
  data: unknown,
  track: readonly string[],
  secrets: readonly string[] = [],
): Reading {
  return readJsonItems(resultJson(data), track, secrets);
}

export function readJsonItems(
  data: unknown,
  track: readonly string[],
  secrets: readonly string[] = [],
): Reading {
  const [identity, ...fields] = track;
  const items = new Map<
    string,
    { fields: string[]; titles: string[]; records: { fields: string; record: unknown }[] }
  >();
  let count = 0;
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    const id = identity ? record[identity] : undefined;
    if (typeof id === "string" || typeof id === "number") {
      const key = String(id);
      const item = items.get(key) ?? { fields: [], titles: [], records: [] };
      const tracked = stableStringify(fields.map((field) => record[field] ?? null));
      item.fields.push(tracked);
      item.records.push({ fields: tracked, record });
      const titleField = TITLE_FIELDS.find((field) => typeof record[field] === "string");
      if (titleField) item.titles.push(String(record[titleField]).slice(0, 120));
      items.set(key, item);
      count++;
    }
    for (const child of Object.values(record)) visit(child);
  };
  visit(redactJsonStrings(data, secrets));
  // IDs can repeat in nested results. Preserve every object's values, independent of order.
  const entries = Object.fromEntries(
    [...items].map(([id, item]) => [
      id,
      `${ITEM_SIGNATURE}${stableStringify({ fields: item.fields.sort(), title: item.titles.sort()[0] ?? null })}`,
    ]),
  );
  const fingerprint = sha256(
    stableStringify(
      Object.fromEntries(
        Object.entries(entries).map(([id, signature]) => [id, itemFields(signature)]),
      ),
    ),
  );
  return count > MAX_TRACKED_ENTRIES
    ? { fingerprint, detail: `${count} watched items; something among them changed.` }
    : {
        fingerprint,
        entries,
        detail: null,
        secrets,
        items: Object.fromEntries([...items].map(([id, item]) => [id, item.records])),
      };
}

/** A result as JSON: the parsed text of an MCP or text result, or the data itself. */
function resultJson(data: unknown): unknown {
  if (isMcpEnvelope(data)) {
    const structured = (data as { structuredContent?: unknown }).structuredContent;
    if (structured && typeof structured === "object") {
      return structured;
    }
    const texts = toolResultTextParts(data);
    if (texts.length > 1) {
      try {
        return texts.map((text) => JSON.parse(text));
      } catch {
        // Some servers split one JSON document across text blocks instead.
      }
    }
  }
  const text = typeof data === "string" || isMcpEnvelope(data) ? toolResultText(data) : null;
  if (text === null) return data;
  try {
    return JSON.parse(text);
  } catch {
    throw new RoutineWatchError("The result is not JSON, so its tracked fields cannot be read.");
  }
}

function redactJsonStrings(value: unknown, secrets: readonly string[]): unknown {
  if (!secrets.length) return value;
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactJsonStrings(item, secrets));
  if (value && typeof value === "object") {
    const redacted: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      redacted[redactSecrets(key, secrets)] = redactJsonStrings(child, secrets);
    }
    return redacted;
  }
  return value;
}

function isMcpEnvelope(data: unknown): boolean {
  return Array.isArray((data as { content?: unknown } | null)?.content);
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** JSON with sorted keys, so the same data always fingerprints the same. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * What a tool returned, as text a bot can read: an MCP result's text parts
 * beside its structured copy, rather than its `{content:[{type:"text",text}]}`
 * envelope. A text block that only repeated the structured data is dropped on
 * the way in, so any text left is supplemental — the note needs both to keep
 * the details that triggered the routine. An error result keeps its text on the
 * way in; when the structured copy only repeats that text, the text alone is the
 * message, and any other diagnostic keeps the structured copy.
 */
export function toolResultText(data: unknown): string {
  if (typeof data === "string") return data;
  const texts = toolResultTextParts(data);
  const { structuredContent: structured, isError } =
    (data as { structuredContent?: unknown; isError?: unknown } | null) ?? {};
  const text = texts.join("\n");
  if (isError === true && text.trim() && repeatsErrorText(structured, text)) return text;
  if (structured && typeof structured === "object") {
    const json = stableStringify(structured);
    return texts.length ? `${text}\n${json}` : json;
  }
  if (texts.length) return text;
  return stableStringify(data ?? null);
}

/**
 * Whether a structured error only repeats the error text: an object whose sole fields are
 * `error` or `message` strings the text already contains. Any other field is a diagnostic the
 * note keeps, with its key.
 */
function repeatsErrorText(data: unknown, text: string): boolean {
  if (data === null || data === undefined) return true;
  if (typeof data !== "object" || Array.isArray(data)) return false;
  return Object.entries(data).every(
    ([key, value]) =>
      (key === "error" || key === "message") && typeof value === "string" && text.includes(value),
  );
}

function toolResultTextParts(data: unknown): string[] {
  const content = (data as { content?: unknown } | null)?.content;
  if (Array.isArray(content)) {
    return content
      .filter(
        (part): part is { type: "text"; text: string } =>
          (part as { type?: unknown })?.type === "text" &&
          typeof (part as { text?: unknown }).text === "string",
      )
      .map((part) => part.text);
  }
  return [];
}
