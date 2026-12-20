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

it("resumes work on foreground after the first pairing check failed without going offline", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
  function Probe() {
    useDeviceRuntime();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  async function screen(state: string) {
    appState.currentState = state;
    await act(async () => root.render(createElement(Probe)));
  }
  try {
    await screen("active");
    await screen("background");
    expect(rpc).not.toHaveBeenCalled();
    await screen("active");
    expect(rpc.mock.calls).toEqual([["devices/claim", { deviceToken: "device-token" }]]);
  } finally {
    await act(async () => root.unmount());
    vi.mocked(phoneCredentialToken).mockReset();
    vi.mocked(subscribePhoneCredential).mockReset();
    vi.unstubAllGlobals();
  }
});
