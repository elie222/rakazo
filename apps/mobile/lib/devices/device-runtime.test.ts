// @vitest-environment jsdom

import { APP_USAGE_TODAY, MAX_APP_USAGE_APPS } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pullDeviceWork, useDeviceRuntime } from "./device-runtime";
import { subscribePhoneCredential } from "./paired-phone";

const rpc = vi.fn();
const usage = vi.hoisted(() => ({
  usageVersion: vi.fn(),
  todayUsage: vi.fn(),
  todayUsageWithAccess: undefined as ReturnType<typeof vi.fn> | undefined,
}));
let deviceWork: (() => void) | undefined;
let token: string | null = "device-token";
let generation = 1;

vi.mock("../api/api", () => ({
  rpc: (...args: unknown[]) => rpc(...args),
  captureApiRequestContext: async () => ({ sessionGeneration: generation }),
}));
vi.mock("../api/session", () => ({
  currentSessionGeneration: () => generation,
  currentReadySessionGeneration: () => generation,
  subscribeSessionGeneration: () => () => undefined,
}));
const appState = vi.hoisted(() => ({ currentState: "active" }));
vi.mock("react-native", () => ({ AppState: appState, Platform: { OS: "android" } }));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => usage }));
vi.mock("../platform/app-foreground", () => ({
  useAppActive: () => appState.currentState === "active",
}));
vi.mock("expo-router", () => ({ usePathname: () => "/" }));
vi.mock("../api/roster-signals", () => ({
  useSpaceChanges: (kind: string, onChange: () => void, enabled: boolean) => {
    if (kind === "deviceWork") deviceWork = enabled ? onChange : undefined;
  },
}));
vi.mock("./paired-phone", () => ({
  loadPhoneCredential: async () => token && { deviceId: "phone-1", token },
  phoneCredentialToken: () => token,
  subscribePhoneCredential: vi.fn(() => () => undefined),
}));

const work = (invocationId: string, actionVersion = 1) => ({
  invocationId,
  action: APP_USAGE_TODAY,
  actionVersion,
  input: { app: "Chat" },
  deadline: "2026-12-02T12:00:00.000Z",
});

beforeEach(() => {
  vi.setSystemTime(new Date("2026-12-02T11:59:30.000Z"));
});

afterEach(() => {
  appState.currentState = "active";
  token = "device-token";
  deviceWork = undefined;
  generation = 1;
  usage.usageVersion.mockReset();
  rpc.mockReset();
  usage.todayUsage.mockReset();
  usage.todayUsageWithAccess = undefined;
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
  vi.mocked(subscribePhoneCredential).mockClear();
  rpc.mockImplementation(async (path: string) =>
    path === "devices/phone" ? { paired: true, grants: [] } : { work: [] },
  );
  try {
    await app.render(false);
    expect(subscribePhoneCredential).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    await app.render();
    expect(subscribePhoneCredential).toHaveBeenCalledOnce();
    expect(rpc.mock.calls.filter(([path]) => path === "devices/claim")).toEqual([
      ["devices/claim", { deviceToken: "device-token" }],
    ]);
  } finally {
    app.close();
    vi.mocked(subscribePhoneCredential).mockClear();
    vi.unstubAllGlobals();
  }
});

it("reports on pairing and resume without reading usage or requiring a grant", async () => {
  const app = runtime();
  usage.todayUsageWithAccess = vi.fn();
  token = null;
  const first = "2026-01-01T00:00:00.001Z";
  rpc.mockImplementation(async (path: string) => {
    if (path === "devices/phone")
      return {
        paired: true,
        grants: [],
        capabilityObservedAt: usage.usageVersion.mock.calls.length ? first : null,
      };
    return path === "devices/claim" ? { work: [] } : { accepted: true };
  });
  usage.usageVersion.mockReturnValueOnce(1).mockReturnValueOnce(null);
  try {
    await app.render();
    expect(rpc).not.toHaveBeenCalled();
    token = "paired";
    await app.render();
    appState.currentState = "background";
    await app.render();
    appState.currentState = "active";
    await app.render();
    const reports = rpc.mock.calls.filter(([path]) => path === "devices/reportCapability");
    expect(reports.map(([, input]) => input)).toEqual(
      ["supported", "unknown"].map((support, i) => ({
        deviceToken: "paired",
        previousObservedAt: i ? first : null,
        capability: {
          actionId: APP_USAGE_TODAY,
          actionVersion: 1,
          support,
          observedAt: expect.any(String),
        },
      })),
    );
    expect(usage.todayUsage).not.toHaveBeenCalled();
    expect(usage.todayUsageWithAccess).not.toHaveBeenCalled();
  } finally {
    app.close();
  }
});

it("catches up a failed revision read on reconnect without delaying work", async () => {
  const app = runtime();
  const pending = deferred<{ accepted: boolean }>();
  const report = vi.fn().mockReturnValue(pending.promise);
  const phone = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({
    paired: true,
    grants: [],
    capabilityObservedAt: null,
  });
  const claim = vi.fn().mockResolvedValue({ work: [] });
  rpc.mockImplementation((path: string) => {
    if (path === "devices/phone") return phone();
    if (path === "devices/reportCapability") return report();
    return claim();
  });
  usage.usageVersion.mockReturnValue(1);
  try {
    await app.render();
    expect(phone).toHaveBeenCalledOnce();
    await act(async () => deviceWork?.());
    expect(claim).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledOnce();
    await act(async () => deviceWork?.());
    expect(claim).toHaveBeenCalledTimes(3);
    await act(async () => pending.resolve({ accepted: true }));
    await act(async () => deviceWork?.());
    expect(phone).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledOnce();
  } finally {
    app.close();
  }
});

it("keeps a reconnect during a failed write and retries with a fresh observation", async () => {
  const app = runtime();
  const first = deferred<{ accepted: boolean }>();
  const revision = "2025-01-01T00:00:00.000Z";
  const write = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ accepted: true });
  rpc.mockImplementation((path: string, input) => {
    if (path === "devices/phone")
      return {
        paired: true,
        grants: [],
        capabilityObservedAt: write.mock.calls.length ? revision : null,
      };
    if (path === "devices/reportCapability") return write(input);
    return { work: [] };
  });
  usage.usageVersion.mockReturnValueOnce(null).mockReturnValue(1);
  try {
    await app.render();
    await act(async () => {
      deviceWork?.();
      deviceWork?.();
    });
    expect(write).toHaveBeenCalledOnce();
    await act(async () => first.reject(new Error("offline")));
    expect(write.mock.calls).toMatchObject([
      [{ previousObservedAt: null, capability: { support: "unknown" } }],
      [{ previousObservedAt: revision, capability: { support: "supported" } }],
    ]);
  } finally {
    app.close();
  }
});

it("discards a delayed revision after switching accounts and pairing again", async () => {
  const app = runtime();
  const old = deferred<unknown>();
  const state = { paired: true, grants: [], capabilityObservedAt: null };
  rpc.mockImplementation(async (path: string, body) => {
    if (path === "devices/phone") return body.deviceToken === "device-token" ? old.promise : state;
    return path === "devices/claim" ? { work: [] } : { accepted: true };
  });
  usage.usageVersion.mockReturnValue(1);
  try {
    await app.render();
    generation++;
    token = "new-phone";
    await app.render();
    await act(async () => old.resolve(state));
    expect(usage.usageVersion).toHaveBeenCalledOnce();
    expect(rpc.mock.calls.filter(([p]) => p === "devices/reportCapability")).toMatchObject([
      [
        "devices/reportCapability",
        { deviceToken: token },
        { requestContext: { sessionGeneration: generation } },
      ],
    ]);
  } finally {
    app.close();
  }
});

it("takes a fresh observation if another report won the same revision", async () => {
  const app = runtime();
  const winner = "2025-04-01T08:00:00.000Z";
  const revisions = [null, winner];
  rpc.mockImplementation(async (path: string) => {
    if (path === "devices/phone")
      return { paired: true, grants: [], capabilityObservedAt: revisions.shift() };
    return path === "devices/claim" ? { work: [] } : { accepted: false };
  });
  usage.usageVersion.mockReturnValueOnce(1).mockReturnValueOnce(null);
  try {
    await app.render();
    expect(
      rpc.mock.calls.filter(([p]) => p === "devices/reportCapability").map(([, body]) => body),
    ).toMatchObject([
      { previousObservedAt: null, capability: { support: "supported" } },
      { previousObservedAt: winner, capability: { support: "unknown" } },
    ]);
    expect(rpc.mock.calls.filter(([p]) => p === "devices/phone")).toHaveLength(2);
  } finally {
    app.close();
  }
});

it("still answers work on a server that has no observation protocol", async () => {
  const app = runtime();
  const pending = [work("old")];
  rpc.mockImplementation(async (path: string) => {
    if (path === "devices/phone") return { paired: true, grants: [APP_USAGE_TODAY] };
    return path === "devices/claim" ? { work: pending.splice(0) } : { accepted: true };
  });
  usage.todayUsage.mockResolvedValue({ status: "permission_required" });
  try {
    await app.render();
    expect(usage.usageVersion).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith("devices/result", {
      deviceToken: token,
      invocationId: "old",
      result: { status: "permission_required" },
    });
  } finally {
    app.close();
  }
});

it("reports only the access check from that read and never repeats it to fill a gap", async () => {
  const result = { status: "permission_required" };
  const appUsageAccess = { allowed: false, observedAt: "2026-12-02T11:59:30.000Z" };
  usage.todayUsageWithAccess = vi
    .fn()
    .mockResolvedValueOnce({ result, appUsageAccess })
    .mockResolvedValueOnce({ result })
    .mockRejectedValueOnce(new Error("native failure"));
  rpc
    .mockResolvedValueOnce({ work: [work("known"), work("default"), work("failed")] })
    .mockResolvedValue({ work: [] });
  await pullDeviceWork();
  expect(usage.todayUsageWithAccess).toHaveBeenCalledTimes(3);
  expect(usage.todayUsageWithAccess).toHaveBeenCalledWith("Chat", MAX_APP_USAGE_APPS);
  expect(usage.todayUsage).not.toHaveBeenCalled();
  expect(
    rpc.mock.calls.filter(([path]) => path === "devices/result").map(([, body]) => body),
  ).toEqual([
    { deviceToken: token, invocationId: "known", result, appUsageAccess },
    { deviceToken: token, invocationId: "default", result },
    { deviceToken: token, invocationId: "failed", result: { status: "unavailable" } },
  ]);
});

it("uses the native check's milliseconds and keeps a refusal even when its timestamp is bad", async () => {
  const result = { status: "permission_required" };
  const refusal = (observedAt: number) => ({
    result,
    appUsageAccess: { allowed: false, observedAt },
  });
  usage.todayUsageWithAccess = vi
    .fn()
    .mockResolvedValueOnce(refusal(1_796_212_770_007))
    .mockResolvedValueOnce(refusal(Number.MAX_SAFE_INTEGER))
    .mockResolvedValueOnce(refusal(1_796_212_770_007.5));
  rpc
    .mockResolvedValueOnce({ work: [work("exact"), work("out-of-range"), work("fraction")] })
    .mockResolvedValue({ work: [] });
  await pullDeviceWork();
  expect(
    rpc.mock.calls.filter(([path]) => path === "devices/result").map(([, body]) => body),
  ).toEqual([
    {
      deviceToken: token,
      invocationId: "exact",
      result,
      appUsageAccess: { allowed: false, observedAt: "2026-12-02T11:59:30.007Z" },
    },
    { deviceToken: token, invocationId: "out-of-range", result },
    { deviceToken: token, invocationId: "fraction", result },
  ]);
});

it("skips work that reaches its deadline during an earlier read and continues the batch", async () => {
  const result = { status: "permission_required" };
  usage.todayUsageWithAccess = vi
    .fn()
    .mockImplementationOnce(async () => {
      vi.setSystemTime(new Date("2026-12-02T12:00:00.000Z"));
      return { result };
    })
    .mockResolvedValue({ result });
  const batch = [
    work("started"),
    work("expired"),
    { ...work("next"), deadline: "2026-12-02T12:00:00.001Z" },
  ];
  rpc.mockResolvedValueOnce({ work: batch }).mockResolvedValue({ work: [] });
  await pullDeviceWork();
  expect(usage.todayUsageWithAccess).toHaveBeenCalledTimes(2);
  expect(
    rpc.mock.calls
      .filter(([path]) => path === "devices/result")
      .map(([, input]) => input.invocationId),
  ).toEqual(["started", "next"]);
});

it("skips the legacy reader if work expires before the fallback starts", async () => {
  const extension = vi.spyOn(usage, "todayUsageWithAccess", "get").mockImplementation(() => {
    queueMicrotask(() => vi.setSystemTime(new Date("2026-12-02T12:00:00.001Z")));
    return undefined;
  });
  rpc.mockResolvedValueOnce({ work: [work("late")] }).mockResolvedValue({ work: [] });
  try {
    await pullDeviceWork();
    expect(usage.todayUsage).not.toHaveBeenCalled();
    expect(rpc.mock.calls.map(([path]) => path)).toEqual(["devices/claim", "devices/claim"]);
  } finally {
    extension.mockRestore();
  }
});

it("answers each claimed invocation, and refuses a version it does not know", async () => {
  usage.todayUsage.mockResolvedValue({ status: "permission_required" });
  const batches = [[work("inv-1"), work("inv-2", 2)]];
  rpc.mockImplementation(async (proc: string) =>
    proc === "devices/claim" ? { work: batches.shift() ?? [] } : { accepted: true },
  );
  await pullDeviceWork();
  expect(usage.todayUsage).toHaveBeenCalledOnce();
  expect(usage.todayUsage).toHaveBeenCalledWith("Chat", MAX_APP_USAGE_APPS);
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
  usage.todayUsage.mockRejectedValueOnce(new Error("native failure")).mockResolvedValue({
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
  const app = runtime();
  token = null;
  vi.mocked(subscribePhoneCredential)
    .mockImplementationOnce(() => () => undefined)
    .mockImplementationOnce((notify) => {
      token = "device-token";
      notify();
      return () => undefined;
    });
  usage.usageVersion.mockReturnValue(1);
  rpc.mockImplementation(async (path: string) => {
    if (path === "devices/phone") return { paired: true, grants: [], capabilityObservedAt: null };
    return path === "devices/claim" ? { work: [] } : { accepted: true };
  });
  try {
    await app.render();
    appState.currentState = "background";
    await app.render();
    expect(rpc).not.toHaveBeenCalled();
    appState.currentState = "active";
    await app.render();
    expect(rpc.mock.calls.filter(([path]) => path === "devices/claim")).toEqual([
      ["devices/claim", { deviceToken: "device-token" }],
    ]);
    expect(rpc.mock.calls.filter(([path]) => path === "devices/reportCapability")).toMatchObject([
      [
        "devices/reportCapability",
        { deviceToken: "device-token" },
        { requestContext: { sessionGeneration: generation } },
      ],
    ]);
  } finally {
    app.close();
    vi.mocked(subscribePhoneCredential).mockReset();
  }
});
