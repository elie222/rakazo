import { calendarHandler } from "./calendar.js";
import { contactsHandler } from "./contacts.js";
import { locationHandler } from "./location.js";
import type { MacAppHandlers } from "./mac-apps.js";
import { mailHandler } from "./mail.js";
import { messagesHandler } from "./messages.js";
import { notesHandler } from "./notes.js";
import { remindersHandler } from "./reminders.js";

/** One handler per request kind the page can send; the type fails to compile when one is missing. */
export const macAppHandlers: MacAppHandlers = {
  calendar: calendarHandler,
  reminders: remindersHandler,
  notes: notesHandler,
  messages: messagesHandler,
  contacts: contactsHandler,
  mail: mailHandler,
  location: locationHandler,
};
