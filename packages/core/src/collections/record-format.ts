import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import { entryDayKeys, localDateKey } from "../calendar/local-day.js";
import { localDayOfIso, parseLocalDate } from "../primitives/time.js";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Local days a collection record covers in `days`. `startsAt`/`endsAt` keep the
 * existing timed and multi-day plotting. Otherwise the first `date` field with a
 * real value is used: a `YYYY-MM-DD` day stays on that calendar date, and a full
 * ISO datetime is plotted on its local day.
 */
export function collectionRecordDayKeys(
  fields: readonly CollectionField[],
  record: Pick<CollectionRecord, "startsAt" | "endsAt"> & {
    values?: CollectionRecord["values"] | null;
  },
  days: readonly Date[],
): string[] {
  if (record.startsAt) return entryDayKeys(record.startsAt, record.endsAt, days);
  const values = record.values;
  if (!values || typeof values !== "object") return [];
  for (const field of fields) {
    if (field.type !== "date") continue;
    const value = values[field.id];
    if (typeof value !== "string") continue;
    const keys = dateFieldDayKeys(value, days);
    if (keys !== null) return keys;
  }
  return [];
}

function dateFieldDayKeys(value: string, days: readonly Date[]): string[] | null {
  const text = value.trim();
  if (!text) return null;
  const day = localDayOfIso(text);
  if (!day) return null;
  if (DATE_ONLY.test(text)) {
    return days.some((candidate) => localDateKey(candidate) === day) ? [day] : [];
  }
  return entryDayKeys(text, null, days);
}

export function collectionRecordTitle(
  fields: readonly CollectionField[],
  record: Pick<CollectionRecord, "values">,
  untitled: string,
): string {
  return collectionRecordTitleSource(fields, record)?.title ?? untitled;
}

export function collectionRecordTitleSource(
  fields: readonly CollectionField[],
  record: Pick<CollectionRecord, "values">,
) {
  const primary = fields.find((f) => f.primary);
  const candidates = [
    primary?.id,
    "title",
    "name",
    ...fields.filter((f) => f.type === "text").map((f) => f.id),
  ];
  for (const id of candidates) {
    if (id === undefined) continue;
    const candidate = record.values[id];
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const field = fields.find((f) => f.id === id);
    return {
      fieldId: id,
      title: field?.type === "select" ? optionLabel(field, candidate).trim() : candidate.trim(),
    };
  }
  return null;
}

function optionLabel(field: CollectionField, value: unknown): string {
  const id = String(value);
  return field.options?.find((opt) => opt.id === id)?.label ?? id;
}

/** Formats a record value for a one-line summary. */
export function formatFieldValue(
  field: CollectionField,
  value: unknown,
  yes: string,
  no: string,
): string {
  if (value === undefined || value === null || value === "") return "";
  if (field.type === "boolean") return value ? yes : no;
  if (field.type === "select") return optionLabel(field, value);
  if (field.type === "multi_select" && Array.isArray(value)) {
    return value.map((item) => optionLabel(field, item)).join(", ");
  }
  if (field.type === "date" && typeof value === "string") {
    // A local midnight can roll into tomorrow in zones that skipped an entire day.
    const day = localDayOfIso(value);
    const date = day?.length === 10 ? new Date(day) : parseLocalDate(value);
    if (date) {
      return date.toLocaleDateString(undefined, {
        timeZone: day?.length === 10 ? "UTC" : undefined,
        month: "short",
        day: "numeric",
        year: "numeric",
      });
    }
  }
  if (Array.isArray(value)) return value.map(String).join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}
