import { calendarHandler } from "./calendar.js";
import type { MacAppHandlers } from "./mac-apps.js";
import { remindersHandler } from "./reminders.js";

/** One handler per request kind the page can send; the type fails to compile when one is missing. */
export const macAppHandlers: MacAppHandlers = {
  calendar: calendarHandler,
  reminders: remindersHandler,
};
