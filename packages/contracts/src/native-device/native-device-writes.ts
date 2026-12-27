import type { NativeDeviceOperation } from "./native-device.js";

/**
 * Actions that change something on the device. Each goes through the regular approval gate, and the
 * device can claim it only once.
 */
export const NATIVE_DEVICE_WRITES: ReadonlySet<NativeDeviceOperation["action"]> = new Set([
  "create_calendar_event",
  "create_reminder",
  "complete_reminder",
  "create_note",
  "draft_mac_mail",
  "send_mac_message",
  "set_alarm",
  "start_timer",
  "cancel_alarm",
]);
