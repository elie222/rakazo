import type { CollectionField, CollectionRecord } from "@rakazo/contracts";

export function collectionRecordTitle(
  fields: readonly CollectionField[],
  record: Pick<CollectionRecord, "values">,
  untitled: string,
): string {
  const primary = fields.find((f) => f.primary);
  const candidates = [
    primary ? record.values[primary.id] : undefined,
    record.values.title,
    record.values.name,
    ...fields.filter((f) => f.type === "text").map((f) => record.values[f.id]),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return untitled;
}

export function formatFieldValue(
  field: CollectionField,
  value: unknown,
  yes: string,
  no: string,
): string {
  if (value === undefined || value === null || value === "") return "";
  if (field.type === "boolean") return value ? yes : no;
  if (field.type === "select") {
    const str = String(value);
    return field.options?.find((opt) => opt.id === str)?.label ?? str;
  }
  if (field.type === "multi_select" && Array.isArray(value)) {
    return value
      .map((item) => {
        const str = String(item);
        return field.options?.find((opt) => opt.id === str)?.label ?? str;
      })
      .join(", ");
  }
  if (field.type === "date" && typeof value === "string") {
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    const parsed = dateOnly
      ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
      : new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toLocaleDateString(undefined, {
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
