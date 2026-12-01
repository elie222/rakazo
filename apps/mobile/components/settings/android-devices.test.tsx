// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import AndroidDevices from "../../app/(settings)/android-devices";
import { queryClient } from "../../lib/query/query";

const fixture = vi.hoisted(() => ({
  server: "https://example.test",
  generation: 1,
  readyGeneration: 1,
  platform: { OS: "android", constants: { Model: "Pixel" } },
  changed: new Set<() => void>(),
  alert: vi.fn(),
  list: vi.fn<() => Promise<{ id: string; name: string }[]>>(),
  local: vi.fn(),
  grant: vi.fn(),
  revoke: vi.fn(),
  pair: vi.fn(),
  allow: vi.fn(),
  consent: vi.fn(),
  available: vi.fn(),
}));
vi.mock("../../lib/api/api", () => ({
  currentApiBase: () => fixture.server,
  subscribeApiBase: () => () => {},
  captureApiRequestContext: async () => ({
    apiBase: fixture.server,
    sessionGeneration: fixture.generation,
    headers: { authorization: "Bearer account" },
  }),
}));
vi.mock("../../lib/api/session", () => ({
  currentSessionGeneration: () => fixture.generation,
  currentReadySessionGeneration: () => fixture.readyGeneration,
  subscribeSessionGeneration: (fn: () => void) => {
    fixture.changed.add(fn);
    return () => fixture.changed.delete(fn);
  },
}));
vi.mock("../../lib/devices/android-device-settings", () => ({
  listAndroidDevices: fixture.list,
  readAndroidSettings: fixture.available,
  readThisAndroid: fixture.local,
  readAndroidGrant: fixture.grant,
  revokeAndroidGrant: fixture.revoke,
  pairThisAndroid: fixture.pair,
  allowThisAndroidUsage: fixture.allow,
  setThisAndroidConsent: fixture.consent,
}));
vi.mock("../../lib/platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../../lib/layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../../lib/native/native", () => ({ useThemedStyles: () => ({}) }));
vi.mock("../../lib/settings/settings-page-styles", () => ({
  createSettingsPageStyles: () => ({}),
}));
vi.mock("expo-router", () => ({ useFocusEffect: (fn: () => void) => useEffect(fn, [fn]) }));
vi.mock("react-native", () => ({
  Alert: { alert: fixture.alert },
  AppState: { currentState: "active" },
  Platform: fixture.platform,
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Text: "p",
  ActivityIndicator: () => <span />,
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./settings-group", () => ({
  SettingsGroup: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({
    title,
    value,
    onPress,
    disabled,
  }: {
    title: string;
    value?: string;
    onPress?: () => void;
    disabled?: boolean;
  }) =>
    onPress ? (
      <button type="button" onClick={onPress} disabled={disabled}>
        {title}
      </button>
    ) : (
      <div>
        {title} {value}
      </div>
    ),
}));
notifyManager.setScheduler((cb) => cb());
const phone = { id: "one", name: "First phone" };
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  vi.resetAllMocks();
  queryClient.clear();
  fixture.generation = 1;
  fixture.readyGeneration = 1;
  fixture.platform.OS = "android";
  fixture.available.mockImplementation(async () => ({
    apiBase: fixture.server,
    sessionGeneration: fixture.generation,
    storageScope: "a".repeat(64),
  }));
  fixture.list.mockResolvedValue([phone, { id: "two", name: "Second phone" }]);
  fixture.local.mockResolvedValue({ paired: false });
  fixture.grant.mockResolvedValue("confirmed");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});
async function show() {
  await act(async () => root.render(<AndroidDevices />));
  await act(flush);
}
function findButton(title: string) {
  return Array.from(host.querySelectorAll("button")).find((b) => b.textContent === title);
}
async function click(title: string) {
  const button = findButton(title);
  expect(button).toBeDefined();
  await act(async () => button!.click());
  await act(flush);
}
async function publishSession(generation: number, readyGeneration: number) {
  await act(async () => {
    fixture.generation = generation;
    fixture.readyGeneration = readyGeneration;
    for (const listener of fixture.changed) listener();
  });
  await act(flush);
}

it("requires a separate tap for each of pairing, device consent and the phone's Action Grant", async () => {
  fixture.list.mockResolvedValue([phone]);
  fixture.grant.mockResolvedValue("not-confirmed");
  fixture.pair.mockImplementation(async () =>
    fixture.local.mockResolvedValue({ paired: true, id: phone.id, enabled: false }),
  );
  fixture.consent.mockImplementation(async () =>
    fixture.local.mockResolvedValue({ paired: true, id: phone.id, enabled: true }),
  );
  await show();
  expect(fixture.pair).not.toHaveBeenCalled();
  await click("Pair this phone");
  expect(fixture.consent).not.toHaveBeenCalled();
  await click("Enable device access");
  expect(fixture.allow).not.toHaveBeenCalled();
  await click(phone.name);
  await click("Allow app usage access");
  expect(fixture.allow).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ sessionGeneration: 1 }),
    phone.id,
    expect.any(Function),
  );
});

it("drops a pending revoke when a different account opens the same device Settings page", async () => {
  await show();
  await click(phone.name);
  await click("Revoke app usage access");
  const accept = fixture.alert.mock.lastCall![2][1].onPress;
  fixture.list.mockResolvedValue([]);
  await publishSession(2, 2);
  await act(async () => accept());
  expect(fixture.revoke).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain(phone.name);
  expect(findButton("Revoke app usage access")).toBeUndefined();
});

it("a prior account's late list never becomes the replacement account's list", async () => {
  const pending = deferred<{ id: string; name: string }[]>();
  fixture.list.mockImplementationOnce(() => pending.promise).mockResolvedValue([]);
  await show();
  await publishSession(2, 2);
  await act(async () => pending.resolve([phone]));
  await act(flush);
  expect(host.textContent).toContain("No paired Android devices");
  expect(host.textContent).not.toContain(phone.name);
});

it("hides the old account and reads the new account once its token is ready in the same generation", async () => {
  await show();
  expect(findButton(phone.name)).toBeDefined();
  fixture.available.mockClear();
  fixture.list.mockClear().mockResolvedValue([{ id: "new", name: "Replacement phone" }]);
  fixture.local.mockClear();

  await publishSession(2, 1);
  expect(findButton(phone.name)).toBeUndefined();
  expect(fixture.available).not.toHaveBeenCalled();
  expect(fixture.list).not.toHaveBeenCalled();
  expect(fixture.local).not.toHaveBeenCalled();

  await publishSession(2, 2);
  expect(fixture.available).toHaveBeenCalledOnce();
  expect(findButton("Replacement phone")).toBeDefined();
  expect(findButton(phone.name)).toBeUndefined();
});

it("a server without the feature issues no device reads or writes", async () => {
  fixture.available.mockResolvedValue(null);
  await show();
  expect(findButton("Pair this phone")).toBeUndefined();
  expect(fixture.list).not.toHaveBeenCalled();
  expect(fixture.local).not.toHaveBeenCalled();
});

it("iOS can manage a real list entry without offering a target-phone operation", async () => {
  fixture.platform.OS = "ios";
  await show();
  await click(phone.name);
  expect(findButton("Revoke app usage access")).toBeDefined();
  expect(findButton("Pair this phone")).toBeUndefined();
  expect(fixture.local).not.toHaveBeenCalled();
});
