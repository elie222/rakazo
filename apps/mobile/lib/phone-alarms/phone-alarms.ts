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
  /** Keeps the label for `account`, the only one `list` gives it back to. */
  setAlarm(hour: number, minute: number, label: string, account: string): Promise<string>;
  startTimer(seconds: number, label: string, account: string): Promise<string>;
  list(
    account: string,
  ): Promise<{ id: string; label?: string; hour?: number; minute?: number; seconds?: number }[]>;
  cancel(id: string): Promise<void>;
};

const ok = (data: unknown): CalendarResponse => ({ status: "ok", data });
const clockTime = (time: string) => time.split(":").map(Number) as [number, number];
const unsupported: CalendarResponse = { status: "unsupported" };
/** Longer than claiming the request and setting the alarm take. */
const SETTING_MS = 5_000;

const listed = async (alarms: AppleAlarms, account: string) =>
  (await alarms.list(account)).map(({ id, label, hour, minute, seconds }) => ({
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

/**
 * Lets a minute that is about to start go by, so the day the phone says is the day it rings. This
 * comes before the request is claimed: an owner who left meanwhile gets no alarm.
 */
async function minuteStarted(operation: PhoneAlarmOperation) {
  if (operation.action !== "set_alarm") return;
  const left = nextRing(...clockTime(operation.input.time)).getTime() - Date.now();
  if (left < SETTING_MS) await new Promise((resolve) => setTimeout(resolve, left));
}

export async function preparePhoneAlarm(
  operation: PhoneAlarmOperation,
  android: boolean,
  currentAccount: () => Promise<string>,
): Promise<CalendarResponse | { perform: () => Promise<CalendarResponse> }> {
  if (android) {
    const clock = requireOptionalNativeModule<AndroidClock>("RakazoAlarms");
    if (!clock || operation.action === "list_alarms" || operation.action === "cancel_alarm")
      return unsupported;
    await minuteStarted(operation);
    return {
      perform: async () => {
        const { label } = operation.input;
        if (operation.action === "start_timer")
          return clock.startTimer(timerSeconds(operation.input), label)
            ? ok({ checkClockApp: true })
            : unsupported;
        const [hour, minute] = clockTime(operation.input.time);
        const ringsOn = localDateKey(nextRing(hour, minute));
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
  const account = await currentAccount();
  await minuteStarted(operation);
  return {
    perform: async () => {
      switch (operation.action) {
        case "set_alarm": {
          const [hour, minute] = clockTime(operation.input.time);
          const { label } = operation.input;
          const ringsOn = localDateKey(nextRing(hour, minute));
          return ok({ id: await alarms.setAlarm(hour, minute, label, account), ringsOn });
        }
        case "start_timer": {
          const { label } = operation.input;
          return ok({ id: await alarms.startTimer(timerSeconds(operation.input), label, account) });
        }
        case "list_alarms":
          return ok({ alarms: await listed(alarms, account) });
        case "cancel_alarm": {
          const { id, time, label } = operation.input;
          const seconds = timerSeconds(operation.input) || undefined;
          const set = (await listed(alarms, account)).some(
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
