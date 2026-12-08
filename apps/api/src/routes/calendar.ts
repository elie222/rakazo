import {
  createCalendarEntry,
  deleteCalendarEntry,
  listCalendarRange,
  updateCalendarEntry,
} from "../content/calendar.js";
import type { RouterContext } from "./context.js";

export function calendarRoutes(ctx: RouterContext) {
  const { deps, calendarEnabled } = ctx;
  return {
    calendar: {
      range: calendarEnabled.calendar.range.handler(({ context, input }) =>
        listCalendarRange(deps.prisma, context.actor, input),
      ),
      createEntry: calendarEnabled.calendar.createEntry.handler(({ context, input }) =>
        createCalendarEntry(deps.prisma, context.actor, input, deps.events),
      ),
      updateEntry: calendarEnabled.calendar.updateEntry.handler(({ context, input }) =>
        updateCalendarEntry(deps.prisma, context.actor, input, deps.events),
      ),
      deleteEntry: calendarEnabled.calendar.deleteEntry.handler(({ context, input }) =>
        deleteCalendarEntry(deps.prisma, context.actor, input.recordId, deps.events),
      ),
    },
  };
}
