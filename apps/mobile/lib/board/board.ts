import { t } from "@lingui/core/macro";
import type {
  Ticket,
  TicketField,
  TicketFieldValue,
  TicketLane,
  TicketStatus,
} from "@rakazo/contracts";
import { groupTicketsIntoLanes, TICKET_STATUSES } from "@rakazo/contracts";
import { sliceWellFormed } from "@rakazo/core";
import { formatCalendarDay } from "../native/calendar-day";

/** The board's columns, in the order the web board shows them. */
export const BOARD_COLUMN_STATUSES = TICKET_STATUSES;

type BoardGrouping = {
  fields?: readonly TicketField[];
  /** Ids of the fields to group by, in order. */
  groupBy?: readonly string[];
  locale?: string;
};

export type BoardSection = {
  key: string;
  title: string;
  tickets: Ticket[];
  /** A lane mixes statuses, so each of its rows says its own. */
  showStatus: boolean;
};

/** A field's value as the board shows it: a day in the reader's format, anything else as stored. */
function fieldValueText(
  field: Pick<TicketField, "type">,
  value: TicketFieldValue,
  locale: string,
): string {
  return field.type === "date" ? formatCalendarDay(String(value), locale) : String(value);
}

/** The values a ticket has for the fields, named and in field order. */
// The row shows the start of a long value; the ticket's fields screen shows all of it.
const SUMMARY_VALUE_MAX_CHARS = 40;

export function ticketFieldSummary(
  ticket: Ticket,
  fields: readonly TicketField[],
  locale: string,
): string {
  return fields
    .flatMap((field) => {
      const value = ticket.fields[field.id];
      if (value === undefined) return [];
      const text = fieldValueText(field, value, locale);
      return `${field.name}: ${text.length > SUMMARY_VALUE_MAX_CHARS ? `${sliceWellFormed(text, SUMMARY_VALUE_MAX_CHARS - 1)}…` : text}`;
    })
    .join("; ");
}

/** The ticket's ref, with its status where the section mixes them. */
export function ticketRefLine(ticket: Ticket, showStatus: boolean): string {
  return showStatus ? `${ticket.ref}, ${ticketStatusLabel(ticket.status)}` : ticket.ref;
}

function laneTitle(laneFields: readonly TicketField[], lane: TicketLane, locale: string): string {
  return laneFields
    .map((field, index) => {
      const value = lane.values[index] ?? null;
      const name = field.name;
      return value === null ? t`No ${name}` : fieldValueText(field, value, locale);
    })
    .join(" / ");
}

/**
 * Groups the board's tickets into sections: one per status in board order, or, when grouped by
 * fields, one per lane with the lane's tickets in status order. Empty sections are dropped.
 * Tickets arrive most recently updated first, so a section reads the same way as the web board
 * without another sort.
 */
export function boardSections(
  tickets: readonly Ticket[],
  { fields = [], groupBy = [], locale = "en" }: BoardGrouping = {},
): BoardSection[] {
  const laneFields = groupBy.flatMap((id) => fields.find((field) => field.id === id) ?? []);
  if (laneFields.length) {
    return groupTicketsIntoLanes(tickets, laneFields).map((lane) => ({
      key: lane.key,
      title: laneTitle(laneFields, lane, locale),
      showStatus: true,
      tickets: BOARD_COLUMN_STATUSES.flatMap((status) =>
        lane.tickets.filter((ticket) => ticket.status === status),
      ),
    }));
  }
  return BOARD_COLUMN_STATUSES.map((status) => ({
    key: status,
    title: ticketStatusLabel(status),
    showStatus: false,
    tickets: tickets.filter((ticket) => ticket.status === status),
  })).filter((section) => section.tickets.length > 0);
}

/** The shown and announced copy for a failed Tasks refresh. `detail` is the translated reason. */
export function boardRefreshFailure(detail: string): string {
  return t`Could not refresh tasks. ${detail}`;
}

/** A ticket's status as the board names it, matching the web board's wording. */
export function ticketStatusLabel(status: TicketStatus): string {
  switch (status) {
    case "todo":
      return t`To do`;
    case "doing":
      return t`In progress`;
    case "review":
      return t`In review`;
    case "blocked":
      return t`Blocked`;
    case "done":
      return t`Done`;
    case "closed":
      return t`Won't do`;
  }
}
