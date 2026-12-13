import { i18n } from "@lingui/core";
import type { TicketField, TicketFieldValue } from "@rakazo/contracts";
import { parseTicketFieldValue } from "@rakazo/contracts";

/** A value as people read it: numbers and dates in the active UI language. */
export function formatTicketFieldValue(field: TicketField, value: TicketFieldValue): string {
  const locale = i18n.locale || "en";
  if (field.type === "number")
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 20 }).format(Number(value));
  if (field.type === "date")
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(
      new Date(`${value}T00:00:00Z`),
    );
  return String(value);
}

export function rawTicketFieldValue(value: TicketFieldValue | null | undefined): string {
  return value === null || value === undefined ? "" : String(value);
}

/** What an input holds as the value to save: null for an empty one, an error for one that is not valid. */
export function parseRawTicketFieldValue(
  field: Pick<TicketField, "name" | "type"> & { choices: readonly string[] },
  raw: string,
): { value: TicketFieldValue | null } | { error: string } {
  if (!raw.trim()) return { value: null };
  return parseTicketFieldValue(field, field.type === "number" ? Number(raw) : raw);
}
