import {
  createCalendarEntry,
  deleteCalendarEntry,
  listCalendarRange,
  updateCalendarEntry,
} from "../content/calendar.js";
import type { RouterContext } from "./context.js";

export function calendarRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  return {
    calendar: {
      range: authed.calendar.range.handler(({ context, input }) =>
        listCalendarRange(deps.prisma, context.actor, input),
      ),
      createEntry: authed.calendar.createEntry.handler(({ context, input }) =>
        createCalendarEntry(deps.prisma, context.actor, input, deps.events),
      ),
      updateEntry: authed.calendar.updateEntry.handler(({ context, input }) =>
        updateCalendarEntry(deps.prisma, context.actor, input, deps.events),
      ),
      deleteEntry: authed.calendar.deleteEntry.handler(({ context, input }) =>
        deleteCalendarEntry(deps.prisma, context.actor, input.recordId, deps.events),
      ),
    },
  };
}
