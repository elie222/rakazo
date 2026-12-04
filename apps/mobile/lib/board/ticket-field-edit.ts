import { t } from "@lingui/core/macro";
import type { Ticket, TicketField, UpdateTicketInput } from "@rakazo/contracts";
import { parseTicketFieldValue } from "@rakazo/contracts";

export type TicketFieldChanges = NonNullable<UpdateTicketInput["fields"]>;

/** A field's value as the screen edits it: text, and empty for no value. */
export function fieldDraft(ticket: Ticket, field: TicketField): string {
  const value = ticket.fields[field.id];
  return value === undefined ? "" : String(value);
}

/**
 * What to send to give a ticket the edited values, only for the fields that differ from what it
 * has. `drafts` holds text by field id, with fields left out unchanged. A person's decimal comma
 * counts as a point.
 */
export function ticketFieldChanges(
  fields: readonly TicketField[],
  ticket: Ticket,
  drafts: Readonly<Record<string, string>>,
): { fields: TicketFieldChanges } | { error: string } {
  const changes: TicketFieldChanges = {};
  for (const field of fields) {
    const draft = (drafts[field.id] ?? fieldDraft(ticket, field)).trim();
    const current = ticket.fields[field.id];
    if (!draft) {
      if (field.required) {
        const name = field.name;
        return { error: t`${name} is required.` };
      }
      if (current !== undefined) changes[field.id] = null;
      continue;
    }
    const parsed = parseTicketFieldValue(
      field,
      field.type === "number" ? Number(draft.replace(",", ".")) : draft,
    );
    if ("error" in parsed) return parsed;
    if (parsed.value !== current) changes[field.id] = parsed.value;
  }
  return { fields: changes };
}
