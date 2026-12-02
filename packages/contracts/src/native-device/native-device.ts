import * as z from "zod";
import {
  CalendarActions,
  CalendarOperation,
  CalendarResults,
  NATIVE_CALENDAR_WINDOW_MS,
} from "../personal-calendar/personal-calendar.js";
import { MailActions, MailOperation, MailResults } from "../personal-mail/personal-mail.js";
import { NotesActions, NotesOperation, NotesResults } from "../personal-notes/personal-notes.js";

/**
 * Apps a device answers beyond its calendar, which every device that answers requests has. A
 * send lists the ones its device can open, and the server asks that device for no others.
 */
export const NativeDeviceApp = z.enum(["notes", "mail"]);
export type NativeDeviceApp = z.infer<typeof NativeDeviceApp>;

/** One request a bot sends to the owner's own device, whichever app answers it. */
export const NativeDeviceOperation = z.discriminatedUnion("action", [
  ...CalendarOperation.options,
  ...NotesOperation.options,
  ...MailOperation.options,
]);
export type NativeDeviceOperation = z.infer<typeof NativeDeviceOperation>;

export const NativeDeviceResults = { ...CalendarResults, ...NotesResults, ...MailResults };

/**
 * Actions that change something on the device. Each asks in the chat and on the device, and the
 * device can claim it only once.
 */
export const NATIVE_DEVICE_WRITES: ReadonlySet<NativeDeviceOperation["action"]> = new Set([
  "create_calendar_event",
  "create_reminder",
  "complete_reminder",
  "create_note",
  "draft_mac_mail",
]);

export function isCalendarOperation(
  operation: NativeDeviceOperation,
): operation is CalendarOperation {
  return Object.hasOwn(CalendarActions, operation.action);
}

/** The app beyond the calendar that must answer this operation, if any. */
export function nativeDeviceApp(operation: NativeDeviceOperation): NativeDeviceApp | undefined {
  if (Object.hasOwn(NotesActions, operation.action)) return "notes";
  if (Object.hasOwn(MailActions, operation.action)) return "mail";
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
