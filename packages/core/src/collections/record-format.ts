import type { CollectionField, CollectionRecord } from "@rakazo/contracts";
import { localDayOfIso, parseLocalDate } from "../primitives/time.js";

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
  locale?: string,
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
      return date.toLocaleDateString(locale, {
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

// Missing or retired choices stay visible together in the unassigned column.
export function collectionBoard(fields: readonly CollectionField[], groupByFieldId?: string) {
  const groupField =
    fields.find((field) => field.id === groupByFieldId && field.type === "select") ??
    fields.find((field) => field.type === "select");
  const options = groupField?.options ?? [];
  const choices = new Set(options.map((option) => option.id));
  const summaryField = fields.find(
    (field) => !field.primary && field.id !== groupField?.id && field.type !== "relation",
  );
  function columnKeyOf(record: Pick<CollectionRecord, "values">) {
    const value = groupField && record.values[groupField.id];
    return typeof value === "string" && choices.has(value) ? value : "";
  }
  return { groupField, options, summaryField, columnKeyOf };
}
