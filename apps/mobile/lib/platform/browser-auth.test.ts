import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SystemAuthBrowser } from "./browser-auth";
import { isPendingSystemAuthCallback, openSystemAuthSession } from "./browser-auth";

const openURL = vi.fn();
const openFallbackAuthSession = vi.fn();
const urlListeners = new Set<(url: string) => void>();
const appStateListeners = new Set<(state: string) => void>();

const browser: SystemAuthBrowser = {
  openURL,
  onUrl: (listener) => {
    urlListeners.add(listener);
    return () => urlListeners.delete(listener);
  },
  onAppState: (listener) => {
    appStateListeners.add(listener);
    return () => appStateListeners.delete(listener);
  },
  openFallbackAuthSession,
};

beforeEach(() => {
  vi.useRealTimers();
  urlListeners.clear();
  appStateListeners.clear();
  openURL.mockReset().mockResolvedValue(undefined);
  openFallbackAuthSession.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

it("tracks pending callback URLs only while a system auth session is in flight", async () => {
  expect(isPendingSystemAuthCallback("rakazo://account?cookie=abc")).toBe(false);

  const pending = openSystemAuthSession("https://auth.example.test/login", "rakazo://account", {
    browser,
  });
  await vi.waitFor(() => expect(openURL).toHaveBeenCalledTimes(1));

  expect(isPendingSystemAuthCallback("rakazo://account?cookie=abc")).toBe(true);
  expect(isPendingSystemAuthCallback("rakazo://thread/123")).toBe(false);

  for (const listener of [...urlListeners]) listener("rakazo://account?cookie=abc");

  await expect(pending).resolves.toEqual({
    type: "success",
    url: "rakazo://account?cookie=abc",
  });
  expect(isPendingSystemAuthCallback("rakazo://account?cookie=abc")).toBe(false);
});

it("cancels an earlier in-flight session when a new system auth session starts", async () => {
  const first = openSystemAuthSession("https://auth.example.test/one", "rakazo://mcp-oauth", {
    browser,
  });
  await vi.waitFor(() => expect(openURL).toHaveBeenCalledTimes(1));

  const second = openSystemAuthSession("https://auth.example.test/two", "rakazo://mcp-oauth", {
    browser,
  });
  await expect(first).resolves.toEqual({ type: "cancel" });
  await vi.waitFor(() => expect(openURL).toHaveBeenCalledTimes(2));

  for (const listener of [...urlListeners]) {
    listener("rakazo://mcp-oauth?code=two&state=mobile-2");
  }
  await expect(second).resolves.toEqual({
    type: "success",
    url: "rakazo://mcp-oauth?code=two&state=mobile-2",
  });
  expect(urlListeners.size).toBe(0);
});
