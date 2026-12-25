import type { Ticket, TicketField } from "./board.js";
import type { TicketFieldValue } from "./ticket-field-value.js";

/** One field's value in a lane; null is the lane for tickets without a value. */
type TicketLaneValue = TicketFieldValue | null;

export type TicketLane = {
  /** Stable for one combination of fields and values, so a client can keep a lane collapsed across reads. */
  key: string;
  /** One value per grouping field, in the order the fields were given. */
  values: TicketLaneValue[];
  tickets: Ticket[];
};

/** Reads a comma separated list of field ids, keeping the ones the board has, once each. */
export function parseTicketLaneFieldIds(
  param: string | null | undefined,
  fields: readonly Pick<TicketField, "id">[],
): string[] {
  const known = new Set(fields.map((field) => field.id));
  const ids = (param ?? "").split(",").filter((id) => known.has(id));
  return [...new Set(ids)];
}

function ticketLaneValues(ticket: Ticket, laneFields: readonly TicketField[]): TicketLaneValue[] {
  return laneFields.map((field) => ticket.fields[field.id] ?? null);
}

function compareLaneValues(field: TicketField, a: TicketLaneValue, b: TicketLaneValue): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  switch (field.type) {
    case "number":
      return Number(a) - Number(b);
    case "date":
      return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
    case "text": {
      const [first, second] = [field.choices.indexOf(String(a)), field.choices.indexOf(String(b))];
      if (first >= 0 && second >= 0) return first - second;
      if (first >= 0 || second >= 0) return second >= 0 ? 1 : -1;
      return String(a).localeCompare(String(b));
    }
  }
}

/**
 * Groups tickets into one lane per distinct combination of the given fields' values, only for
 * combinations that have tickets. Lanes sort by the first field, then the next. A choice field
 * follows the order of its choices, text sorts by locale, numbers by size and dates by day, and
 * a missing value always comes last.
 */
export function groupTicketsIntoLanes(
  tickets: readonly Ticket[],
  laneFields: readonly TicketField[],
): TicketLane[] {
  const lanes = new Map<string, TicketLane>();
  for (const ticket of tickets) {
    const values = ticketLaneValues(ticket, laneFields);
    const key = JSON.stringify(laneFields.map((field, index) => [field.id, values[index]]));
    const lane = lanes.get(key);
    if (lane) lane.tickets.push(ticket);
    else lanes.set(key, { key, values, tickets: [ticket] });
  }
  return [...lanes.values()].sort((a, b) => {
    for (const [index, field] of laneFields.entries()) {
      const order = compareLaneValues(field, a.values[index] ?? null, b.values[index] ?? null);
      if (order !== 0) return order;
    }
    return 0;
  });
}

/**
 * The field changes that move a ticket into a lane: the lane's values where the ticket differs,
 * null where the lane has no value. Null is returned when the lane cannot hold the ticket
 * because it has no value for a required field.
 */
export function laneFieldChanges(
  ticket: Ticket,
  laneFields: readonly TicketField[],
  values: readonly TicketLaneValue[],
): Record<string, TicketLaneValue> | null {
  const changes: Record<string, TicketLaneValue> = {};
  for (const [index, field] of laneFields.entries()) {
    const value = values[index] ?? null;
    if (value === (ticket.fields[field.id] ?? null)) continue;
    if (value === null && field.required) return null;
    changes[field.id] = value;
  }
  return changes;
}
