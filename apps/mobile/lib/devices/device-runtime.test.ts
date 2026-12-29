// @vitest-environment jsdom
import { APP_USAGE_TODAY } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { pullDeviceWork, useDeviceRuntime } from "./device-runtime";
import { phoneCredentialToken, subscribePhoneCredential } from "./paired-phone";

const rpc = vi.fn();
const readTodayUsage = vi.fn();

vi.mock("../api/api", () => ({ rpc: (...args: unknown[]) => rpc(...args) }));
const appState = vi.hoisted(() => ({ currentState: "active" }));
vi.mock("react-native", () => ({ AppState: appState }));
vi.mock("../platform/app-foreground", () => ({
  useAppActive: () => appState.currentState === "active",
}));
vi.mock("expo-router", () => ({ usePathname: () => "/" }));
vi.mock("../api/roster-signals", () => ({ useSpaceChanges: vi.fn() }));
vi.mock("./app-usage", () => ({
  appUsageSupported: true,
  readTodayUsage: (...args: unknown[]) => readTodayUsage(...args),
}));
vi.mock("./paired-phone", () => ({
  loadPhoneCredential: async () => ({ deviceId: "phone-1", token: "device-token" }),
  phoneCredentialToken: vi.fn(() => "device-token"),
  subscribePhoneCredential: vi.fn(() => () => undefined),
}));

const work = (invocationId: string, actionVersion = 1) => ({
  invocationId,
  action: APP_USAGE_TODAY,
  actionVersion,
  input: { app: "Chat" },
  deadline: "2026-12-02T12:00:00.000Z",
});

afterEach(() => {
  appState.currentState = "active";
  rpc.mockReset();
  readTodayUsage.mockReset();
});

it("answers each claimed invocation, and refuses a version it does not know", async () => {
  readTodayUsage.mockResolvedValue({ status: "permission_required" });
  const batches = [[work("inv-1"), work("inv-2", 2)]];
  rpc.mockImplementation(async (proc: string) =>
    proc === "devices/claim" ? { work: batches.shift() ?? [] } : { accepted: true },
  );
  await pullDeviceWork();
  expect(readTodayUsage).toHaveBeenCalledOnce();
  expect(readTodayUsage).toHaveBeenCalledWith("Chat");
  expect(rpc.mock.calls).toEqual([
    ["devices/claim", { deviceToken: "device-token" }],
    [
      "devices/result",
      {
        deviceToken: "device-token",
        invocationId: "inv-1",
        result: { status: "permission_required" },
      },
    ],
    [
      "devices/result",
      { deviceToken: "device-token", invocationId: "inv-2", result: { status: "unavailable" } },
    ],
    ["devices/claim", { deviceToken: "device-token" }],
  ]);
});

it("answers the rest when reading usage or posting one result fails", async () => {
  readTodayUsage.mockRejectedValueOnce(new Error("native failure")).mockResolvedValue({
    status: "permission_required",
  });
  rpc
    .mockResolvedValueOnce({ work: [work("inv-1"), work("inv-2"), work("inv-3")] })
    .mockResolvedValueOnce({ accepted: true })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ accepted: true })
    .mockResolvedValueOnce({ work: [] });
  await pullDeviceWork();
  expect(rpc.mock.calls.slice(1, -1).map(([, body]) => [body.invocationId, body.result])).toEqual([
    ["inv-1", { status: "unavailable" }],
    ["inv-2", { status: "permission_required" }],
    ["inv-3", { status: "permission_required" }],
  ]);
});

it("claims once more when a signal arrives during a pull", async () => {
  const firstClaim = deferred<{ work: never[] }>();
  rpc.mockReturnValueOnce(firstClaim.promise).mockResolvedValue({ work: [] });
  const first = pullDeviceWork();
  const second = pullDeviceWork();
  const third = pullDeviceWork();
  expect(second).toBe(first);
  expect(third).toBe(first);
  firstClaim.resolve({ work: [] });
  await first;
  expect(rpc).toHaveBeenCalledTimes(2);
});

it("claims nothing while the app is in the background", async () => {
  appState.currentState = "background";
  await pullDeviceWork();
  expect(rpc).not.toHaveBeenCalled();
});

function runtime() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  function Runtime({ ready }: { ready: boolean }) {
    useDeviceRuntime(ready);
    return null;
  }
  return {
    render: (ready = true) => act(async () => root.render(createElement(Runtime, { ready }))),
    close: () => act(() => root.unmount()),
  };
}

it("waits for the saved server and login before subscribing to phone work", async () => {
  const app = runtime();
  rpc.mockResolvedValue({ work: [] });
  try {
    await app.render(false);
    expect(subscribePhoneCredential).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    await app.render();
    expect(subscribePhoneCredential).toHaveBeenCalledOnce();
    expect(rpc.mock.calls).toEqual([["devices/claim", { deviceToken: "device-token" }]]);
  } finally {
    app.close();
    vi.mocked(subscribePhoneCredential).mockClear();
    vi.unstubAllGlobals();
  }
});

it("resumes work on foreground after the first pairing check failed without going offline", async () => {
  const app = runtime();
  let token: string | null = null;
  vi.mocked(phoneCredentialToken).mockImplementation(() => token);
  vi.mocked(subscribePhoneCredential)
    .mockImplementationOnce(() => () => undefined)
    .mockImplementationOnce((notify) => {
      token = "device-token";
      notify();
      return () => undefined;
    });
  rpc.mockResolvedValue({ work: [] });
  try {
    await app.render();
    appState.currentState = "background";
    await app.render();
    expect(rpc).not.toHaveBeenCalled();
    appState.currentState = "active";
    await app.render();
    expect(rpc.mock.calls).toEqual([["devices/claim", { deviceToken: "device-token" }]]);
  } finally {
    app.close();
    vi.mocked(phoneCredentialToken).mockReset();
    vi.mocked(subscribePhoneCredential).mockReset();
    vi.unstubAllGlobals();
  }
});
