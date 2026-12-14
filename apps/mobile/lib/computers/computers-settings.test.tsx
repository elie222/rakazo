// @vitest-environment jsdom

import { deferred, flush } from "@autobots/core/test-async";
import { i18n } from "@lingui/core";
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ComputersSettings from "../../app/(settings)/computers";
import { listUserDevices, removeUserDevice } from "../account/user-devices";
import { queryClient } from "../query/query";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
}));

vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({ destructive: "#f00" }) }));
vi.mock("../native/native", () => ({
  native: { groupedPage: "#fff", secondaryLabel: "#888" },
  useThemedStyles: (create: () => unknown) => create(),
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => "space-fixture",
  captureApiRequestContext: async (spaceId: string | null = "space-fixture") => ({
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-autobots-space-id": spaceId } : {},
  }),
  rpc: (method: string, _body: unknown) => {
    throw new Error(`Unexpected ${method}`);
  },
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../account/user-devices", () => ({
  listUserDevices: vi.fn(),
  removeUserDevice: vi.fn(),
}));
vi.mock("expo-router", () => ({
  useRouter: () => ({ push: mocks.push }),
  useFocusEffect: (effect: () => (() => void) | undefined) =>
    useEffect(() => effect() ?? undefined, [effect]),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
// The native menu as one button per choice.
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    actions,
    onPressAction,
    children,
  }: {
    actions: Array<{ id: string; title: string; state?: string }>;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children?: ReactNode;
  }) => (
    <div>
      {children}
      {actions.map((action) => (
        <button
          key={action.id}
          type="button"
          aria-pressed={action.state === "on"}
          onClick={() => onPressAction({ nativeEvent: { event: action.id } })}
        >
          {`Choose ${action.title}`}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: ({ label, children }: { label?: string; children?: ReactNode }) => (
    <section>
      {label ? <h3>{label}</h3> : null}
      {children}
    </section>
  ),
  SettingsRow: ({
    title,
    value,
    detail,
    accessibilityLabel,
    disabled,
    onPress,
  }: {
    title: string;
    value?: string;
    detail?: string;
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) => (
    <button
      type="button"
      aria-label={accessibilityLabel ?? title}
      disabled={disabled}
      onClick={onPress}
    >
      {title}
      {value}
      {detail}
    </button>
  ),
}));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View,
    ScrollView: ({
      children,
      refreshControl,
    }: {
      children?: ReactNode;
      refreshControl?: ReactNode;
    }) => (
      <div>
        {refreshControl}
        {children}
      </div>
    ),
    RefreshControl: ({ onRefresh, refreshing }: { onRefresh: () => void; refreshing: boolean }) => (
      <button type="button" aria-label="Refresh" aria-busy={refreshing} onClick={onRefresh} />
    ),
    Text: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
    ActivityIndicator: ({ accessibilityLabel }: { accessibilityLabel?: string }) => (
      <span role="status" aria-label={accessibilityLabel} />
    ),
    Alert: { alert: vi.fn() },
    StyleSheet: { create: (styles: unknown) => styles },
  };
});

// Cache updates reach the screen inside act instead of on a later timer.
notifyManager.setScheduler((callback) => callback());

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  queryClient.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function settle() {
  await act(flush);
  await act(flush);
}
async function render() {
  await act(async () => root.render(<ComputersSettings />));
  await settle();
}
function button(label: string) {
  return [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === label || candidate.textContent === label,
  );
}
function lastAlertButtons() {
  return (vi.mocked(Alert.alert).mock.calls.at(-1)?.[2] ?? []) as Array<{
    text?: string;
    style?: string;
    onPress?: () => void;
  }>;
}

const laptop = { deviceId: "d1", name: "Laptop", connected: true };
const desk = { deviceId: "d2", name: "Desk PC", connected: false };
it("lists paired computers and removes one after confirmation", async () => {
  vi.mocked(listUserDevices).mockResolvedValueOnce([laptop, desk]).mockResolvedValue([laptop]);
  vi.mocked(removeUserDevice).mockResolvedValue();
  await render();
  expect(container.textContent).toContain("LaptopConnected");
  expect(container.textContent).toContain("Desk PCOffline");

  await act(async () => button("Remove Desk PC, Offline")?.click());
  expect(Alert.alert).toHaveBeenCalledWith(
    "Remove Desk PC?",
    "This computer will stop running bots for your account",
    expect.arrayContaining([expect.objectContaining({ text: "Cancel", style: "cancel" })]),
  );
  expect(removeUserDevice).not.toHaveBeenCalled();
  await act(async () =>
    lastAlertButtons()
      .find((b) => b.style === "destructive")
      ?.onPress?.(),
  );
  await settle();
  expect(removeUserDevice).toHaveBeenCalledWith("d2");
  expect(container.textContent).not.toContain("Desk PC");
  expect(container.textContent).toContain("LaptopConnected");
});

it("hides a computer while its removal is pending and shows it again when it fails", async () => {
  const finishRemove = deferred();
  vi.mocked(listUserDevices).mockResolvedValue([laptop]);
  vi.mocked(removeUserDevice).mockReturnValue(finishRemove.promise);
  await render();
  await act(async () => button("Remove Laptop, Connected")?.click());
  await act(async () =>
    lastAlertButtons()
      .find((b) => b.style === "destructive")
      ?.onPress?.(),
  );
  expect(container.textContent).not.toContain("Laptop");
  await act(async () => finishRemove.reject(new Error("offline")));
  await settle();
  expect(container.textContent).toContain("LaptopConnected");
  expect(container.textContent).toContain("offline");
});

it("keeps a removed computer gone when the list read after it fails", async () => {
  vi.mocked(listUserDevices)
    .mockResolvedValueOnce([laptop, desk])
    .mockRejectedValue(new Error("offline"));
  vi.mocked(removeUserDevice).mockResolvedValue();
  await render();
  await act(async () => button("Remove Desk PC, Offline")?.click());
  await act(async () =>
    lastAlertButtons()
      .find((b) => b.style === "destructive")
      ?.onPress?.(),
  );
  await settle();
  expect(container.textContent).not.toContain("Desk PC");
  expect(container.textContent).toContain("LaptopConnected");
});

it("says when none are paired, and retries a failed load", async () => {
  vi.mocked(listUserDevices).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([]);
  await render();
  expect(container.textContent).toContain("offline");
  await act(async () => button("Retry")?.click());
  await settle();
  expect(container.textContent).toContain("No paired computers");
  expect(container.textContent).not.toContain("offline");
});
