// @vitest-environment jsdom
import type { NativeCalendarRequest, PhoneAlarmOperation } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../phone-alarms/phone-alarms";
import { useDeviceCalendar } from "./use-device-calendar";

const phone = vi.hoisted(() => ({
  os: "ios",
  app: "active",
  appListeners: new Set<() => void>(),
  generation: 1,
  user: "user-a",
  signal: () => {},
  rpc: vi.fn(),
  setAlarm: vi.fn(),
}));
vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return phone.app;
    },
    addEventListener: (_: string, listener: () => void) => {
      phone.appListeners.add(listener);
      return { remove: () => phone.appListeners.delete(listener) };
    },
  },
  Platform: {
    get OS() {
      return phone.os;
    },
  },
}));
vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: () => ({ authorize: async () => true, setAlarm: phone.setAlarm }),
}));
vi.mock("../api/api", () => ({
  captureApiRequestContext: async () => ({}),
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => null,
  rpc: phone.rpc,
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => phone.generation }));
vi.mock("../api/roster-signals", () => ({
  useSpaceChanges: (_: string, read: () => void) => {
    phone.signal = read;
  },
}));
vi.mock("../platform/monitoring", () => ({ reportMobileError: vi.fn() }));
vi.mock("../preferences/all-accounts", () => ({
  accountKey: ({ apiBase, userId }: { apiBase: string; userId: string }) => `${apiBase} ${userId}`,
}));
vi.mock("./device-calendar-key", () => ({ nativeCalendarDeviceKey: () => "device" }));

const alarm: PhoneAlarmOperation = {
  action: "set_alarm",
  input: { time: "07:00", label: "Wake up" },
};
let requests: { id: string; user: string; expiresAt: number }[] = [];
const claimed: string[] = [];
let root: Root;

/** The server's side: a request goes only to its own account, until it expires or is stopped. */
async function serve(method: string, input: { id?: string }) {
  if (method === "me") return { userId: phone.user };
  const open = requests.filter((row) => row.user === phone.user && row.expiresAt > Date.now());
  const answer = open.map(
    (row): NativeCalendarRequest => ({
      id: row.id,
      runId: "run",
      threadId: "thread",
      remainingMs: row.expiresAt - Date.now(),
      operation: alarm,
    }),
  );
  if (method === "threads/nativeCalendarPending") return answer;
  if (method === "threads/nativeCalendarResult") return true;
  const row = answer.find(({ id }) => id === input.id) ?? null;
  if (row) claimed.push(row.id);
  requests = requests.filter(({ id }) => id !== row?.id);
  return row;
}

async function ask(id: string) {
  requests.push({ id, user: phone.user, expiresAt: Date.now() + 90_000 });
  phone.signal();
  await vi.advanceTimersByTimeAsync(0);
}

function moveApp(state: string) {
  phone.app = state;
  act(() => {
    for (const listener of phone.appListeners) listener();
  });
}

function Chat() {
  useDeviceCalendar("bot", true);
  return null;
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: new Date(2026, 11, 25, 6, 59, 57) });
  Object.assign(phone, { app: "active", generation: 1, user: "user-a" });
  phone.rpc.mockReset().mockImplementation(serve);
  phone.setAlarm.mockReset().mockReturnValue("0b7e4c1a-52f3-4e0b-9c55-3d2a1f6e8b90");
  requests = [];
  claimed.length = 0;
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Chat />));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const signedOut = () => {
  phone.generation += 1;
  phone.user = "";
};
it.each([
  ["leaves", () => moveApp("background"), () => moveApp("active")],
  ["leaves and stays away", () => moveApp("background"), () => {}],
  ["presses Stop", () => requests.splice(0), () => {}],
  ["signs out", signedOut, () => {}],
  [
    "changes account",
    () => {
      signedOut();
      phone.user = "user-b";
    },
    () => {},
  ],
])(
  "sets nothing for an owner who %s before the minute starts, however late the timer runs",
  async (_, away, back) => {
    for (const os of ["ios", "android"]) {
      phone.os = os;
      vi.setSystemTime(new Date(2026, 11, 25, 6, 59, 57));
      await ask(`late-${os}`);
      expect(vi.getTimerCount()).toBe(1);
      away();
      // The phone stops the timer while the app sleeps, and the clock goes on without it.
      vi.setSystemTime(new Date(2026, 11, 27, 19, 0));
      back();
      await ask(`second-${os}`);
      expect(claimed).toEqual([]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(claimed).not.toContain(`late-${os}`);

      phone.user ||= "user-a";
      if (phone.app !== "active") moveApp("active");
      phone.signal();
      await vi.advanceTimersByTimeAsync(0);
      expect(claimed).toEqual([`second-${os}`]);
      expect(phone.setAlarm).toHaveBeenCalledTimes(1);
      phone.setAlarm.mockClear();
      claimed.length = 0;
    }
  },
);

it("sets the alarm once for an owner who stays, and keeps its name for their account", async () => {
  phone.os = "ios";
  await ask("stays");
  expect(claimed).toEqual([]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(claimed).toEqual(["stays"]);
  expect(phone.setAlarm.mock.calls).toEqual([[7, 0, "Wake up", "https://app.example.test user-a"]]);
  expect(phone.rpc).toHaveBeenCalledWith(
    "threads/nativeCalendarResult",
    expect.objectContaining({
      response: expect.objectContaining({
        data: expect.objectContaining({ ringsOn: "2026-12-26" }),
      }),
    }),
    expect.anything(),
  );
});
