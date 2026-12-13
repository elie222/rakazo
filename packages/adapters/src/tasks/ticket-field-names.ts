import type { TicketField, TicketFieldValue } from "@rakazo/contracts";
import { parseTicketFieldValue } from "@rakazo/contracts";

/** How much of a text value a bot sees where many tickets are shown at once. */
export const FIELD_VALUE_PREVIEW_CHARS = 100;

type ValuesById = Record<string, TicketFieldValue>;

// Leaves room for the tickets in a list result, which shares the tool result limit.
const BOARD_FIELDS_TEXT_LIMIT = 3_000;

/**
 * A board's fields as a model reads them: name, type, and only the constraints that apply. Models
 * work with names, so ids never reach them. Long choice lists become a count; a value outside
 * them is refused with the full list.
 */
export function describeTicketFields(fields: TicketField[]) {
  const described = fields.map(({ name, type, required, choices }) => ({
    name,
    type,
    ...(required ? { required } : {}),
    ...(choices.length ? { choices } : {}),
  }));
  if (JSON.stringify(described).length <= BOARD_FIELDS_TEXT_LIMIT) return described;
  return described.map(({ choices, ...field }) =>
    choices ? { ...field, choiceCount: choices.length } : field,
  );
}

/** Re-keys a ticket's values from field ids to field names, in the board's field order. */
export function ticketValuesByName(fields: TicketField[], values: ValuesById): ValuesById {
  return Object.fromEntries(
    fields.flatMap((field) => (field.id in values ? [[field.name, values[field.id]!]] : [])),
  );
}

/**
 * Re-keys values a model wrote from field names to field ids. A null clears a value on update;
 * on create it means no value, which a new ticket already has.
 */
export function ticketValuesById(
  fields: TicketField[],
  named: unknown,
  keepNull: boolean,
): { values: Record<string, TicketFieldValue | null> } | { error: string } {
  if (typeof named !== "object" || named === null || Array.isArray(named))
    return { error: "fields must be an object keyed by field name." };
  const byName = new Map(fields.map((field) => [field.name, field]));
  const values: Record<string, TicketFieldValue | null> = {};
  for (const [name, value] of Object.entries(named)) {
    const field = byName.get(name);
    if (!field)
      return {
        error: `Unknown field ${name}. ${
          fields.length
            ? `Fields: ${fields.map((f) => f.name).join(", ")}.`
            : "This board has no fields."
        }`,
      };
    if (value === null) {
      if (keepNull) values[field.id] = null;
      continue;
    }
    const parsed = parseTicketFieldValue(field, value);
    if ("error" in parsed) return parsed;
    values[field.id] = parsed.value;
  }
  return { values };
}
