import { t } from "@lingui/core/macro";
import type { Ticket, TicketField, TicketFieldValue, UpdateTicketInput } from "@rakazo/contracts";
import { parseTicketFieldValue } from "@rakazo/contracts";

export type TicketFieldChanges = NonNullable<UpdateTicketInput["fields"]>;

/** A field's value as the screen edits it: text, and empty for no value. */
export function fieldDraft(ticket: Ticket, field: TicketField): string {
  const value = ticket.fields[field.id];
  return value === undefined ? "" : String(value);
}

/** Checks what was typed for a field and returns the value to store. A decimal comma counts as a point. */
export function parseFieldText(
  field: Pick<TicketField, "name" | "type" | "choices">,
  text: string,
): ReturnType<typeof parseTicketFieldValue> {
  const typed = text.trim();
  return parseTicketFieldValue(
    field,
    field.type === "number" ? (typed ? Number(typed.replace(",", ".")) : Number.NaN) : typed,
  );
}

/**
 * What to send to give a ticket the edited values, only for the fields that differ from what it
 * has. `drafts` holds text by field id; fields left out are unchanged and not checked.
 */
export function ticketFieldChanges(
  fields: readonly TicketField[],
  ticket: Ticket,
  drafts: Readonly<Record<string, string>>,
): { fields: TicketFieldChanges } | { error: string } {
  const changes: TicketFieldChanges = {};
  for (const field of fields) {
    if (!(field.id in drafts)) continue;
    const draft = drafts[field.id]!.trim();
    const current = ticket.fields[field.id];
    if (!draft) {
      if (field.required) {
        const name = field.name;
        return { error: t`${name} is required.` };
      }
      if (current !== undefined) changes[field.id] = null;
      continue;
    }
    const parsed = parseFieldText(field, draft);
    if ("error" in parsed) return parsed;
    if (parsed.value !== current) changes[field.id] = parsed.value;
  }
  return { fields: changes };
}

/** The values to create a ticket with, from text by field id; empty means none. */
export function newTicketFieldValues(
  fields: readonly TicketField[],
  drafts: Readonly<Record<string, string>>,
): { fields: Record<string, TicketFieldValue> } | { error: string } {
  const values: Record<string, TicketFieldValue> = {};
  for (const field of fields) {
    const draft = (drafts[field.id] ?? "").trim();
    if (!draft) {
      if (!field.required) continue;
      const name = field.name;
      return { error: t`${name} is required.` };
    }
    const parsed = parseFieldText(field, draft);
    if ("error" in parsed) return parsed;
    values[field.id] = parsed.value;
  }
  return { fields: values };
}
