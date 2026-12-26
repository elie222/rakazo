import type { CalendarResponse, PhoneAlarmOperation } from "@rakazo/contracts";
import { timerSeconds } from "@rakazo/contracts";
import { localDateKey } from "@rakazo/core";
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
  list(): Promise<
    { id: string; label?: string; hour?: number; minute?: number; seconds?: number }[]
  >;
  cancel(id: string): Promise<void>;
};

const ok = (data: unknown): CalendarResponse => ({ status: "ok", data });
const clockTime = (time: string) => time.split(":").map(Number) as [number, number];
const unsupported: CalendarResponse = { status: "unsupported" };
/** Longer than a phone takes to set an alarm. */
const SETTING_MS = 5_000;

const listed = async (alarms: AppleAlarms) =>
  (await alarms.list()).map(({ id, label, hour, minute, seconds }) => ({
    id,
    label,
    time: hour === undefined ? undefined : `${pad(hour)}:${pad(minute)}`,
    seconds,
  }));
const pad = (part = 0) => String(part).padStart(2, "0");

/** When this phone next shows `hour`:`minute`, by the rule of Android's Clock app. */
function nextRing(hour: number, minute: number) {
  const ring = new Date();
  ring.setHours(hour, minute, 0, 0);
  // The night the clocks go back shows this time twice, and the second one counts.
  const again = new Date(ring.getTime() + 3_600_000);
  if (again.getHours() === hour && again.getMinutes() === minute) ring.setTime(again.getTime());
  if (ring.getTime() <= Date.now()) ring.setDate(ring.getDate() + 1);
  return ring;
}

/** The day the alarm about to be set rings. Lets a minute that is about to start go by first. */
async function ringDate(hour: number, minute: number) {
  const left = nextRing(hour, minute).getTime() - Date.now();
  if (left < SETTING_MS) await new Promise((resolve) => setTimeout(resolve, left));
  return localDateKey(nextRing(hour, minute));
}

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
        if (operation.action === "start_timer")
          return clock.startTimer(timerSeconds(operation.input), label)
            ? ok({ checkClockApp: true })
            : unsupported;
        const [hour, minute] = clockTime(operation.input.time);
        const ringsOn = await ringDate(hour, minute);
        return clock.setAlarm(hour, minute, label)
          ? ok({ checkClockApp: true, ringsOn })
          : unsupported;
      },
    };
  }
  const alarms = requireOptionalNativeModule<AppleAlarms>("RakazoAlarms");
  const allowed = await alarms?.authorize();
  if (!alarms || allowed == null) return unsupported;
  if (!allowed) return { status: "denied" };
  return {
    perform: async () => {
      switch (operation.action) {
        case "set_alarm": {
          const [hour, minute] = clockTime(operation.input.time);
          const ringsOn = await ringDate(hour, minute);
          return ok({ id: await alarms.setAlarm(hour, minute, operation.input.label), ringsOn });
        }
        case "start_timer": {
          const { label } = operation.input;
          return ok({ id: await alarms.startTimer(timerSeconds(operation.input), label) });
        }
        case "list_alarms":
          return ok({ alarms: await listed(alarms) });
        case "cancel_alarm": {
          const { id, time, label } = operation.input;
          const seconds = timerSeconds(operation.input) || undefined;
          const set = (await listed(alarms)).some(
            (alarm) =>
              alarm.id.toLowerCase() === id.toLowerCase() &&
              alarm.time === time &&
              alarm.seconds === seconds &&
              alarm.label === label,
          );
          if (!set) return { status: "unavailable" };
          await alarms.cancel(id);
          return ok({ id });
        }
      }
    },
  };
}
