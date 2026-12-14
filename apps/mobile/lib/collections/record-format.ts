import type { CollectionField } from "@rakazo/contracts";

function optionLabel(field: CollectionField, value: unknown): string {
  const id = String(value);
  return field.options?.find((opt) => opt.id === id)?.label ?? id;
}

/** Formats a record value for a one-line summary in the record list. */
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
  return String(value);
}
