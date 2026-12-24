import * as z from "zod";
import {
  MacMessagesActions,
  MacMessagesOperation,
  MacMessagesResults,
} from "../mac-messages/mac-messages.js";
import {
  CalendarActions,
  CalendarOperation,
  CalendarResults,
  NATIVE_CALENDAR_WINDOW_MS,
} from "../personal-calendar/personal-calendar.js";
import {
  ContactsActions,
  ContactsOperation,
  ContactsResults,
} from "../personal-contacts/personal-contacts.js";
import {
  LocationActions,
  LocationOperation,
  LocationResults,
} from "../personal-location/personal-location.js";
import { MailActions, MailOperation, MailResults } from "../personal-mail/personal-mail.js";
import { NotesActions, NotesOperation, NotesResults } from "../personal-notes/personal-notes.js";
import {
  PhoneAlarmActions,
  PhoneAlarmOperation,
  PhoneAlarmResults,
} from "../phone-alarms/phone-alarms.js";

type NativeDeviceApp = "notes" | "messages" | "contacts" | "mail" | "location" | "alarms";

/** One request a bot sends to the owner's own device, whichever app answers it. */
export const NativeDeviceOperation = z.discriminatedUnion("action", [
  ...CalendarOperation.options,
  ...NotesOperation.options,
  ...MacMessagesOperation.options,
  ...ContactsOperation.options,
  ...MailOperation.options,
  ...LocationOperation.options,
  ...PhoneAlarmOperation.options,
]);
export type NativeDeviceOperation = z.infer<typeof NativeDeviceOperation>;

export const NativeDeviceResults = {
  ...CalendarResults,
  ...NotesResults,
  ...MacMessagesResults,
  ...ContactsResults,
  ...MailResults,
  ...LocationResults,
  ...PhoneAlarmResults,
};

export function isCalendarOperation(
  operation: NativeDeviceOperation,
): operation is CalendarOperation {
  return Object.hasOwn(CalendarActions, operation.action);
}

export function isPhoneAlarmOperation(
  operation: NativeDeviceOperation,
): operation is PhoneAlarmOperation {
  return Object.hasOwn(PhoneAlarmActions, operation.action);
}

/** The app beyond the calendar that must answer this operation, if any. */
export function nativeDeviceApp(operation: NativeDeviceOperation): NativeDeviceApp | undefined {
  if (Object.hasOwn(NotesActions, operation.action)) return "notes";
  if (Object.hasOwn(MacMessagesActions, operation.action)) return "messages";
  if (Object.hasOwn(ContactsActions, operation.action)) return "contacts";
  if (Object.hasOwn(MailActions, operation.action)) return "mail";
  if (Object.hasOwn(LocationActions, operation.action)) return "location";
  if (isPhoneAlarmOperation(operation)) return "alarms";
  return undefined;
}

export const NativeCalendarRequest = z.object({
  id: z.string().min(1).max(512),
  runId: z.string().min(1).max(512),
  threadId: z.string().min(1).max(512),
  remainingMs: z.number().int().min(0).max(NATIVE_CALENDAR_WINDOW_MS),
  operation: NativeDeviceOperation,
});
export type NativeCalendarRequest = z.infer<typeof NativeCalendarRequest>;
