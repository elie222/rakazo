import type { NativeCalendarRequest } from "@rakazo/contracts";
import { PhoneAlarmOperation } from "@rakazo/contracts";
import { serveNativeRequests } from "@rakazo/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { preparePhoneAlarm } from "./phone-alarms";

const native = vi.hoisted(() => ({
  authorize: vi.fn(),
  setAlarm: vi.fn(),
  startTimer: vi.fn(),
  list: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => native }));

// Friday, on the phone's own clock.
beforeEach(() => vi.useFakeTimers({ now: new Date(2026, 11, 25, 6, 30) }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const id = "0B7E4C1A-52F3-4E0B-9C55-3D2A1F6E8B90";
const wake: PhoneAlarmOperation = {
  action: "set_alarm",
  input: { time: "07:00", label: "Wake up" },
};
const listed = { id, hour: 7, minute: 0, label: "Wake up" };
const cancel: PhoneAlarmOperation = {
  action: "cancel_alarm",
  input: { id, time: "07:00", label: "Wake up" },
};

const account = async () => "account-a";
async function serve(operation: PhoneAlarmOperation, android: boolean) {
  const prepared = await preparePhoneAlarm(operation, android, account);
  return "status" in prepared ? prepared : prepared.perform();
}

it("sets an iPhone alarm only when performed, once the owner allowed it", async () => {
  native.authorize.mockResolvedValueOnce(null);
  expect(await preparePhoneAlarm(wake, false, account)).toEqual({ status: "unsupported" });
  native.authorize.mockResolvedValueOnce(false);
  expect(await preparePhoneAlarm(wake, false, account)).toEqual({ status: "denied" });
  native.authorize.mockResolvedValue(true);
  native.setAlarm.mockResolvedValue(id);
  const prepared = await preparePhoneAlarm(wake, false, account);
  expect(native.setAlarm).not.toHaveBeenCalled();
  expect("perform" in prepared && (await prepared.perform())).toEqual({
    status: "ok",
    data: { id, ringsOn: "2026-12-25" },
  });
  expect(native.setAlarm).toHaveBeenCalledExactlyOnceWith(7, 0, "Wake up", "account-a");
});

it("cancels only an iPhone alarm that is still set", async () => {
  native.authorize.mockResolvedValue(true);
  native.list.mockResolvedValueOnce([]);
  expect(await serve(cancel, false)).toEqual({ status: "unavailable" });
  expect(native.cancel).not.toHaveBeenCalled();
  native.list.mockResolvedValueOnce([listed]);
  expect(await serve(cancel, false)).toEqual({ status: "ok", data: { id } });
  expect(native.cancel).toHaveBeenCalledWith(id);
});

it("cancels an iPhone alarm whose id comes in lowercase", async () => {
  native.authorize.mockResolvedValue(true);
  native.list.mockResolvedValueOnce([listed]);
  const input = { ...cancel.input, id: id.toLowerCase() };
  expect(await serve({ action: "cancel_alarm", input }, false)).toMatchObject({ status: "ok" });
});

it("never claims that Android's Clock app saved the request", async () => {
  const timer: PhoneAlarmOperation = {
    action: "start_timer",
    input: { minutes: 20, label: "Pasta" },
  };
  native.startTimer.mockReturnValueOnce(true);
  expect(await serve(timer, true)).toEqual({ status: "ok", data: { checkClockApp: true } });
  native.startTimer.mockReturnValueOnce(false);
  expect(await serve(timer, true)).toEqual({ status: "unsupported" });
  expect(await serve(cancel, true)).toEqual({ status: "unsupported" });
});

it("turns the written time and duration into what the phone takes, within a day", async () => {
  const label = "Pasta";
  const alarm = (time: string) => ({
    action: "set_alarm",
    input: { time, label },
  });
  const timer = (input: object) => ({ action: "start_timer", input: { ...input, label } });
  native.setAlarm.mockReset().mockReturnValue(true);
  native.startTimer.mockReset().mockReturnValue(true);
  for (const request of [
    alarm("07:05"),
    alarm("23:59"),
    timer({ seconds: 1 }),
    timer({ hours: 1, minutes: 30, seconds: 5 }),
    timer({ minutes: 1_440 }),
  ])
    await serve(PhoneAlarmOperation.parse(request), true);
  expect(native.setAlarm.mock.calls).toEqual([
    [7, 5, label],
    [23, 59, label],
  ]);
  expect(native.startTimer.mock.calls).toEqual([
    [1, label],
    [5_405, label],
    [86_400, label],
  ]);
  for (const time of ["7:05", "24:00", "07:60"])
    expect(PhoneAlarmOperation.safeParse(alarm(time)).success).toBe(false);
  for (const input of [{}, { hours: 24, seconds: 1 }])
    expect(PhoneAlarmOperation.safeParse(timer(input)).error?.issues[0]?.message).toBe(
      "A timer needs hours, minutes or seconds, 24 hours at most in total.",
    );
});

it("names what is set, and cancels only what the owner was shown", async () => {
  native.authorize.mockResolvedValue(true);
  const pasta = { id: "7D1C2B3A-0F4E-4A5B-8C6D-9E0F1A2B3C4D", seconds: 1_200, label: "Pasta" };
  native.list.mockResolvedValue([listed, { ...listed, label: undefined }, pasta]);
  expect(await serve({ action: "list_alarms", input: {} }, false)).toEqual({
    status: "ok",
    data: { alarms: [{ id, time: "07:00", label: "Wake up" }, { id, time: "07:00" }, pasta] },
  });
  expect(native.list).toHaveBeenLastCalledWith("account-a");
  native.list.mockResolvedValue([listed, pasta]);
  native.cancel.mockClear();
  for (const input of [
    { id, time: "07:30", label: "Wake up" },
    { id, time: "07:00", label: "School run" },
    { id: pasta.id, time: "20:00", label: "Pasta" },
    { id: pasta.id, minutes: 10, label: "Pasta" },
  ])
    expect(await serve({ action: "cancel_alarm", input }, false)).toEqual({
      status: "unavailable",
    });
  expect(native.cancel).not.toHaveBeenCalled();
  const input = { id: pasta.id, minutes: 20, label: "Pasta" };
  expect(await serve({ action: "cancel_alarm", input }, false)).toMatchObject({ status: "ok" });
  // Another account's alarm comes without its name, and its time is enough to cancel it.
  native.list.mockResolvedValue([{ ...listed, label: undefined }]);
  const unnamed = { id, time: "07:00" };
  expect(await serve({ action: "cancel_alarm", input: unnamed }, false)).toMatchObject({
    status: "ok",
  });
});

const LONDON = "Europe/London";
const TOKYO = "Asia/Tokyo";
it.each([
  // The same moment on both clocks, whatever time zone the account has.
  ["London, still Saturday", LONDON, "2026-12-26T18:16:00Z", "23:00", "2026-12-26"],
  ["Tokyo, already Sunday", TOKYO, "2026-12-26T18:16:00Z", "23:00", "2026-12-27"],
  ["London, passed today", LONDON, "2026-12-26T18:16:00Z", "07:00", "2026-12-27"],
  ["Tokyo, still ahead today", TOKYO, "2026-12-26T18:16:00Z", "07:00", "2026-12-27"],
  ["the minute it already is", LONDON, "2026-12-26T07:00:00Z", "07:00", "2026-12-27"],
  // Clocks go forward from 01:00 to 02:00 on 29 March.
  ["the skipped hour", LONDON, "2026-03-29T00:10:00Z", "01:30", "2026-03-29"],
  ["past the skipped hour", LONDON, "2026-03-29T00:10:00Z", "00:05", "2026-03-30"],
  // Clocks go back from 02:00 to 01:00 on 25 October.
  ["the repeated hour, before it", LONDON, "2026-10-24T23:10:00Z", "01:30", "2026-10-25"],
  ["the repeated hour, passed once", LONDON, "2026-10-25T00:45:00Z", "01:30", "2026-10-25"],
  ["the repeated hour, passed twice", LONDON, "2026-10-25T01:45:00Z", "01:30", "2026-10-26"],
])("says the day its own clock next shows the time: %s", async (_, zone, now, time, ringsOn) => {
  vi.stubEnv("TZ", zone);
  vi.setSystemTime(new Date(now));
  native.authorize.mockResolvedValue(true);
  native.setAlarm.mockReset().mockReturnValue(id);
  const alarm: PhoneAlarmOperation = { action: "set_alarm", input: { time, label: "Wake up" } };
  expect(await serve(alarm, false)).toEqual({ status: "ok", data: { id, ringsOn } });
  expect(await serve(alarm, true)).toEqual({
    status: "ok",
    data: { checkClockApp: true, ringsOn },
  });
});

it("lets a minute about to start go by, so the day it says is the day it rings", async () => {
  vi.setSystemTime(new Date(2026, 11, 25, 6, 59, 59, 990));
  native.authorize.mockResolvedValue(true);
  let setAt = 0;
  native.setAlarm.mockReset().mockImplementation(() => {
    setAt = Date.now();
    return id;
  });
  const answer = serve(wake, false);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await answer).toMatchObject({ data: { ringsOn: "2026-12-26" } });
  expect(setAt).toBeGreaterThanOrEqual(new Date(2026, 11, 25, 7).getTime());
});

it.each([
  ["left and came back", { back: true }],
  ["left for good", {}],
  ["signed out or changed account", { session: true }],
  ["pressed Stop", { stopped: true, back: true }],
])("sets nothing once the timer runs late for an owner who %s", async (_, after) => {
  native.authorize.mockResolvedValue(true);
  native.setAlarm.mockReset().mockReturnValue(id);
  for (const android of [false, true]) {
    vi.setSystemTime(new Date(2026, 11, 25, 6, 59, 57));
    const expiresAt = { late: Date.now() + 90_000, next: 0 };
    const phone = { active: true, session: 1 };
    const claimed: string[] = [];
    const reports: unknown[] = [];
    const serveOpen = () => {
      const session = phone.session;
      const open = (): NativeCalendarRequest[] =>
        (["late", "next"] as const)
          .filter((name) => expiresAt[name] > Date.now() && !claimed.includes(name))
          .map((name) => ({
            id: name,
            runId: "run",
            threadId: "thread",
            remainingMs: expiresAt[name] - Date.now(),
            operation: wake,
          }));
      return serveNativeRequests({
        deviceKey: "device",
        current: () => phone.active && phone.session === session,
        pending: async () => open(),
        prepare: ({ operation }) =>
          preparePhoneAlarm(operation as PhoneAlarmOperation, android, account),
        claim: async (ids) => {
          const request = open().find((row) => row.id === ids.id) ?? null;
          if (request) claimed.push(request.id);
          return request;
        },
        report: async ({ response }) => reports.push(response),
        failed: (error) => {
          throw error;
        },
      });
    };

    const late = serveOpen();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    phone.active = false;
    if ("session" in after) phone.session += 1;
    if ("stopped" in after) expiresAt.late = 0;
    // The phone holds the timer while the app sleeps, and the clock goes on without it.
    vi.setSystemTime(new Date(2026, 11, 27, 19));
    if ("back" in after || "session" in after) phone.active = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await late;
    expect(claimed).toEqual([]);
    expect(native.setAlarm).not.toHaveBeenCalled();

    phone.active = true;
    expiresAt.next = Date.now() + 90_000;
    await serveOpen();
    expect(claimed).toEqual(["next"]);
    expect(reports).toMatchObject([{ status: "ok", data: { ringsOn: "2026-12-28" } }]);
    native.setAlarm.mockClear();
  }
});
