import type { NativeDeviceOperation } from "./native-device.js";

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
  "send_mac_message",
]);
