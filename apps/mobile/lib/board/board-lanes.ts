import type { Ticket, TicketField, TicketFieldValue } from "@rakazo/contracts";

export type BoardLaneValue = { field: TicketField; value: TicketFieldValue | null };

export type BoardLane = {
  /** The same for tickets with the same values, so a lane keeps its identity between reads. */
  key: string;
  values: BoardLaneValue[];
  tickets: Ticket[];
};

function compareValues(
  field: TicketField,
  a: TicketFieldValue | null,
  b: TicketFieldValue | null,
): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  if (typeof a === "number" && typeof b === "number") return a - b;
  const [x, y] = [String(a), String(b)];
  if (field.choices.length) {
    // A value no longer among the choices sorts after the listed ones.
    const [i, j] = [x, y].map((value) => {
      const index = field.choices.indexOf(value);
      return index === -1 ? field.choices.length : index;
    });
    if (i !== j) return i! - j!;
  }
  // A day written as YYYY-MM-DD also sorts chronologically as text.
  return x.localeCompare(y);
}

/**
 * Groups tickets into one lane per distinct combination of the selected fields' values. Lanes run
 * by the first field, then the next: choices in their listed order, text alphabetically for the
 * reader's locale, numbers by size, days chronologically, and no value last. Tickets keep the
 * order they arrived in. With nothing selected every ticket is in one lane.
 */
export function boardLanes(
  tickets: readonly Ticket[],
  fields: readonly TicketField[],
  selectedIds: readonly string[],
): BoardLane[] {
  const selected = selectedIds.flatMap((id) => fields.find((field) => field.id === id) ?? []);
  const lanes = new Map<string, BoardLane>();
  for (const ticket of tickets) {
    const values = selected.map((field) => ({ field, value: ticket.fields[field.id] ?? null }));
    const key = JSON.stringify(values.map((entry) => entry.value));
    const lane = lanes.get(key);
    if (lane) lane.tickets.push(ticket);
    else lanes.set(key, { key, values, tickets: [ticket] });
  }
  return [...lanes.values()].sort((a, b) => {
    for (const [index, { field, value }] of a.values.entries()) {
      const order = compareValues(field, value, b.values[index]!.value);
      if (order !== 0) return order;
    }
    return 0;
  });
}
