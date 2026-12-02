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
import { NotesActions, NotesOperation, NotesResults } from "../personal-notes/personal-notes.js";

/**
 * Apps a device answers beyond its calendar, which every device that answers requests has. A
 * send lists the ones its device can open, and the server asks that device for no others.
 */
export const NativeDeviceApp = z.enum(["notes", "messages"]);
export type NativeDeviceApp = z.infer<typeof NativeDeviceApp>;

/** One request a bot sends to the owner's own device, whichever app answers it. */
export const NativeDeviceOperation = z.discriminatedUnion("action", [
  ...CalendarOperation.options,
  ...NotesOperation.options,
  ...MacMessagesOperation.options,
]);
export type NativeDeviceOperation = z.infer<typeof NativeDeviceOperation>;

export const NativeDeviceResults = { ...CalendarResults, ...NotesResults, ...MacMessagesResults };

export function isCalendarOperation(
  operation: NativeDeviceOperation,
): operation is CalendarOperation {
  return Object.hasOwn(CalendarActions, operation.action);
}

/** The app beyond the calendar that must answer this operation, if any. */
export function nativeDeviceApp(operation: NativeDeviceOperation): NativeDeviceApp | undefined {
  if (Object.hasOwn(NotesActions, operation.action)) return "notes";
  if (Object.hasOwn(MacMessagesActions, operation.action)) return "messages";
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
