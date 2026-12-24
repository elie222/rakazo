import type { CalendarResponse, PhoneAlarmOperation } from "@rakazo/contracts";
import { requireOptionalNativeModule } from "expo-modules-core";

/** Android's Clock app takes a request without confirming it, so this only says it was asked. */
type AndroidClock = {
  setAlarm(hour: number, minute: number, label: string): boolean;
  startTimer(seconds: number, label: string): boolean;
};
type AppleAlarms = {
  /** Null when this iOS version has no alarms for apps. */
  authorize(): Promise<boolean | null>;
  setAlarm(hour: number, minute: number, label: string): Promise<string>;
  startTimer(seconds: number, label: string): Promise<string>;
  list(): Promise<{ id: string }[]>;
  cancel(id: string): Promise<void>;
};

const ok = (data: unknown): CalendarResponse => ({ status: "ok", data });
const unsupported: CalendarResponse = { status: "unsupported" };

export async function preparePhoneAlarm(
  operation: PhoneAlarmOperation,
  android: boolean,
): Promise<CalendarResponse | { perform: () => Promise<CalendarResponse> }> {
  if (android) {
    const clock = requireOptionalNativeModule<AndroidClock>("RakazoAlarms");
    if (!clock || operation.action === "list_alarms" || operation.action === "cancel_alarm")
      return unsupported;
    return {
      perform: async () => {
        const { label } = operation.input;
        const asked =
          operation.action === "set_alarm"
            ? clock.setAlarm(operation.input.hour, operation.input.minute, label)
            : clock.startTimer(operation.input.seconds, label);
        return asked ? ok({ checkClockApp: true }) : unsupported;
      },
    };
  }
  const alarms = requireOptionalNativeModule<AppleAlarms>("RakazoAlarms");
  const allowed = await alarms?.authorize();
  if (!alarms || allowed == null) return unsupported;
  if (!allowed) return { status: "denied" };
  if (operation.action === "set_alarm") {
    const { hour, minute, label } = operation.input;
    return { perform: async () => ok({ id: await alarms.setAlarm(hour, minute, label) }) };
  }
  if (operation.action === "start_timer") {
    const { seconds, label } = operation.input;
    return { perform: async () => ok({ id: await alarms.startTimer(seconds, label) }) };
  }
  if (operation.action === "list_alarms")
    return { perform: async () => ok({ alarms: await alarms.list() }) };
  const { id } = operation.input;
  const set = (await alarms.list()).some((alarm) => alarm.id.toLowerCase() === id.toLowerCase());
  if (!set) return { status: "unavailable" };
  return {
    perform: async () => {
      await alarms.cancel(id);
      return ok({ id });
    },
  };
}
