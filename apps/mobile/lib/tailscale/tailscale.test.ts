import { flush } from "@rakazo/core/test-async";
import { requireOptionalNativeModule } from "expo-modules-core";
import { dismissBrowser, openBrowserAsync } from "expo-web-browser";
import { beforeEach, expect, it, vi } from "vitest";
import type * as Tailscale from "./tailscale.js";

const platform = vi.hoisted(() => ({ OS: "ios" }));
vi.mock("react-native", () => ({ Platform: platform }));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: vi.fn() }));
vi.mock("expo-web-browser", () => ({ openBrowserAsync: vi.fn(), dismissBrowser: vi.fn() }));

const LOGIN = "https://login.example/a/one";

function fakeNative(start: unknown) {
  const listeners: Array<(status: unknown) => void> = [];
  return {
    native: {
      getStatus: () => ({ state: "off" }),
      start: vi.fn(async () => start),
      stop: vi.fn(),
      signOut: vi.fn(),
      setLogUpload: vi.fn(async (on: boolean) => ({ state: "connected", logUpload: on })),
      addListener: (_event: string, listener: (status: unknown) => void) => {
        listeners.push(listener);
        return { remove: () => listeners.splice(listeners.indexOf(listener), 1) };
      },
    },
    emit: (status: unknown) => {
      for (const listener of listeners) listener(status);
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.mocked(openBrowserAsync).mockReset();
  vi.mocked(dismissBrowser).mockReset();
  platform.OS = "ios";
});

it("reads a status of an unknown shape as unsupported", async () => {
  const { parseTailscaleStatus } = await import("./tailscale.js");

  expect(parseTailscaleStatus({ state: "exploded" })).toEqual({ state: "unsupported" });
});

it("is unsupported on Android without asking for the native module", async () => {
  platform.OS = "android";
  const { refreshTailscaleStatus, parseTailscaleStatus } = await import("./tailscale.js");

  refreshTailscaleStatus();

  expect(requireOptionalNativeModule).not.toHaveBeenCalled();
  expect(parseTailscaleStatus(undefined).state).toBe("unsupported");
});

it("opens the sign-in page once when it arrives after turning on", async () => {
  const fake = fakeNative({ state: "starting" });
  vi.mocked(requireOptionalNativeModule).mockReturnValue(fake.native);
  vi.mocked(openBrowserAsync).mockReturnValue(new Promise(() => {}));
  const tailscale = await import("./tailscale.js");
  const unsubscribe = subscribeForTest(tailscale);

  await tailscale.startTailscale();
  fake.emit({ state: "needsLogin", loginUrl: LOGIN });
  fake.emit({ state: "needsLogin", loginUrl: LOGIN });
  await flush();

  expect(openBrowserAsync).toHaveBeenCalledExactlyOnceWith(LOGIN);
  unsubscribe();
});

it("closes the sign-in page once the device is connected", async () => {
  const fake = fakeNative({ state: "needsLogin", loginUrl: LOGIN });
  vi.mocked(requireOptionalNativeModule).mockReturnValue(fake.native);
  vi.mocked(openBrowserAsync).mockReturnValue(new Promise(() => {}));
  const tailscale = await import("./tailscale.js");
  const unsubscribe = subscribeForTest(tailscale);

  await tailscale.startTailscale();
  fake.emit({ state: "connected", deviceName: "test-device" });
  await flush();

  expect(dismissBrowser).toHaveBeenCalledOnce();
  unsubscribe();
});

it("closes the sign-in page once the device waits for the admin's approval", async () => {
  const fake = fakeNative({ state: "needsLogin", loginUrl: LOGIN });
  vi.mocked(requireOptionalNativeModule).mockReturnValue(fake.native);
  vi.mocked(openBrowserAsync).mockReturnValue(new Promise(() => {}));
  const tailscale = await import("./tailscale.js");
  const unsubscribe = subscribeForTest(tailscale);

  await tailscale.startTailscale();
  fake.emit({ state: "needsApproval", deviceName: "test-device" });
  await flush();

  expect(dismissBrowser).toHaveBeenCalledOnce();
  unsubscribe();
});

it("does not open the sign-in page the user did not ask for", async () => {
  const fake = fakeNative({ state: "off" });
  vi.mocked(requireOptionalNativeModule).mockReturnValue(fake.native);
  const tailscale = await import("./tailscale.js");
  const unsubscribe = subscribeForTest(tailscale);

  fake.emit({ state: "needsLogin", loginUrl: LOGIN });
  await flush();

  expect(openBrowserAsync).not.toHaveBeenCalled();
  unsubscribe();
});

it("turns diagnostic logs off and publishes the restarted device's status", async () => {
  const fake = fakeNative({ state: "off" });
  vi.mocked(requireOptionalNativeModule).mockReturnValue(fake.native);
  const tailscale = await import("./tailscale.js");
  const listener = vi.fn();
  const unsubscribe = tailscale.subscribeTailscaleStatus(listener);

  await tailscale.setTailscaleLogUpload(false);

  expect(fake.native.setLogUpload).toHaveBeenCalledExactlyOnceWith(false);
  expect(listener).toHaveBeenCalledOnce();
  expect(tailscale.parseTailscaleStatus({ state: "off", logUpload: false })).toEqual({
    state: "off",
    logUpload: false,
  });
  unsubscribe();
});

/** Subscribes the way `useTailscaleStatus` does, without rendering. */
function subscribeForTest(tailscale: typeof Tailscale) {
  return tailscale.subscribeTailscaleStatus(() => {});
}

it("tells the app only when its ts.net connections switch way", async () => {
  const fake = fakeNative({ state: "starting" });
  vi.mocked(requireOptionalNativeModule).mockReturnValue(fake.native);
  const { watchTailnetRoute } = await import("./tailscale.js");
  const { subscribeTailnetRoute } = await import("./tailnet-route.js");
  const switched = vi.fn();
  subscribeTailnetRoute(switched);
  const unwatch = watchTailnetRoute();

  fake.emit({ state: "starting" });
  fake.emit({ state: "needsLogin", loginUrl: LOGIN });
  expect(switched).not.toHaveBeenCalled();
  fake.emit({ state: "connected" });
  fake.emit({ state: "connected", deviceName: "phone" });
  expect(switched).toHaveBeenCalledOnce();
  fake.emit({ state: "off" });
  expect(switched).toHaveBeenCalledTimes(2);

  unwatch();
  fake.emit({ state: "connected" });
  expect(switched).toHaveBeenCalledTimes(2);
});
