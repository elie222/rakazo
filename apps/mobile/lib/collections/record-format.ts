import type { CollectionField } from "@rakazo/contracts";
import { isValidCalendarDay } from "../calendar/calendar-event-draft";
import { localDateOfDay } from "../native/calendar-day";
import { recordDateDay } from "./record-draft";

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
    const day = recordDateDay(value);
    if (isValidCalendarDay(day)) {
      return localDateOfDay(day).toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
    }
  }
  if (Array.isArray(value)) return value.map(String).join(", ");
  return String(value);
}
