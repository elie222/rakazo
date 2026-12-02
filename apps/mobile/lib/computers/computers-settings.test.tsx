// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import type { ComputerSizeSetting } from "@rakazo/contracts";
import { deferred, flush } from "@rakazo/core/test-async";
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { Alert } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ComputersSettings from "../../app/(settings)/computers";
import { listUserDevices, removeUserDevice, renameUserDevice } from "../account/user-devices";
import { queryClient } from "../query/query";

const mocks = vi.hoisted(() => ({
  cloud: vi.fn(),
  setSize: vi.fn(),
  push: vi.fn(),
  renamed: vi.fn<(value: string) => string>(),
  /** Each device row's screen reader actions, by its accessibility label. */
  rowActions: new Map<string, (actionName: string) => void>(),
}));

vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../appearance/appearance", () => ({
  mobileTokens: () => ({ destructive: "#f00" }),
  resolveMobileAppearance: () => "light",
}));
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
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
  rpc: (method: string, body: unknown) => {
    if (method === "cloudComputers/size/get") return mocks.cloud(body);
    if (method === "cloudComputers/size/set") return mocks.setSize(body);
    throw new Error(`Unexpected ${method}`);
  },
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../account/user-devices", () => ({
  listUserDevices: vi.fn(),
  removeUserDevice: vi.fn(),
  renameUserDevice: vi.fn(),
}));
// The text prompt answers at once with what the test chose.
vi.mock("../../components/bots/profile-edit-dialog", () => ({
  useTextEditDialog: () => ({
    ask: (value: string, onCommit: (next: string) => void) => onCommit(mocks.renamed(value)),
    dialog: null,
  }),
}));
vi.mock("expo-router", () => ({
  useRouter: () => ({ push: mocks.push }),
  useFocusEffect: (effect: () => (() => void) | undefined) =>
    useEffect(() => effect() ?? undefined, [effect]),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
// The native menu as one button per choice, named after the menu's title when it has one.
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    title,
    actions,
    onPressAction,
    children,
  }: {
    title?: string;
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
          aria-label={title ? `${title}: ${action.title}` : undefined}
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
    onAccessibilityAction,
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
    onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
  }) => {
    if (onAccessibilityAction)
      mocks.rowActions.set(accessibilityLabel ?? title, (actionName) =>
        onAccessibilityAction({ nativeEvent: { actionName } }),
      );
    return (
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
    );
  },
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
  mocks.cloud.mockResolvedValue(null);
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
const cloud: ComputerSizeSetting = {
  savedSize: "standard",
  size: "standard",
  available: ["standard", "large"],
  canManage: true,
};
function sizeRow() {
  return button("Computer size");
}

it("lists paired computers and removes one after confirmation", async () => {
  vi.mocked(listUserDevices).mockResolvedValueOnce([laptop, desk]).mockResolvedValue([laptop]);
  vi.mocked(removeUserDevice).mockResolvedValue();
  await render();
  expect(container.textContent).toContain("LaptopConnected");
  expect(container.textContent).toContain("Desk PCOffline");

  await act(async () => button("Desk PC: Remove")?.click());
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

it("renames a computer from its menu", async () => {
  vi.mocked(listUserDevices)
    .mockResolvedValueOnce([laptop, desk])
    .mockResolvedValue([laptop, { ...desk, name: "Studio Mac" }]);
  vi.mocked(renameUserDevice).mockResolvedValue();
  mocks.renamed.mockReturnValue("Studio Mac");
  await render();

  await act(async () => button("Desk PC: Rename")?.click());
  await settle();
  expect(mocks.renamed).toHaveBeenCalledWith("Desk PC");
  expect(renameUserDevice).toHaveBeenCalledWith("d2", "Studio Mac");
  expect(container.textContent).toContain("Studio MacOffline");
});

it("offers a computer's menu choices to screen readers", async () => {
  vi.mocked(listUserDevices).mockResolvedValue([desk]);
  vi.mocked(removeUserDevice).mockResolvedValue();
  await render();
  await act(async () => mocks.rowActions.get("Desk PC, Offline")?.("remove"));
  expect(vi.mocked(Alert.alert).mock.calls.at(-1)?.[0]).toBe("Remove Desk PC?");
});

it("hides a computer while its removal is pending and shows it again when it fails", async () => {
  const finishRemove = deferred();
  vi.mocked(listUserDevices).mockResolvedValue([laptop]);
  vi.mocked(removeUserDevice).mockReturnValue(finishRemove.promise);
  await render();
  await act(async () => button("Laptop: Remove")?.click());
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
  await act(async () => button("Desk PC: Remove")?.click());
  await act(async () =>
    lastAlertButtons()
      .find((b) => b.style === "destructive")
      ?.onPress?.(),
  );
  await settle();
  expect(container.textContent).not.toContain("Desk PC");
  expect(container.textContent).toContain("LaptopConnected");
});

it("says when the computer size fails to load and retries it", async () => {
  vi.mocked(listUserDevices).mockResolvedValue([]);
  mocks.cloud.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(cloud);
  await render();
  expect(container.textContent).toContain("offline");
  expect(container.textContent).not.toContain("No paired computers");
  await act(async () => button("Retry")?.click());
  await settle();
  expect(container.textContent).not.toContain("offline");
  expect(mocks.cloud).toHaveBeenLastCalledWith({ scope: "account" });
  expect(sizeRow()?.textContent).toBe("Computer sizeStandard");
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

it("shows the account's computer size above paired computers and changes it", async () => {
  vi.mocked(listUserDevices).mockResolvedValue([laptop]);
  mocks.cloud.mockResolvedValueOnce(cloud).mockResolvedValue({
    ...cloud,
    savedSize: "large",
    size: "large",
  });
  mocks.setSize.mockResolvedValue({ ok: true });
  await render();
  const text = container.textContent ?? "";
  expect(text.indexOf("Computer size")).toBeLessThan(text.indexOf("Your devices"));

  await act(async () => button("Choose Large (uses 2× hours)")?.click());
  await settle();
  expect(mocks.setSize).toHaveBeenCalledWith({ scope: "account", size: "large" });
  expect(sizeRow()?.textContent).toBe("Computer sizeLarge (uses 2× hours)Applies on next start.");
});

it("keeps a confirmed size selected when refreshing it fails", async () => {
  vi.mocked(listUserDevices).mockResolvedValue([]);
  mocks.cloud.mockResolvedValueOnce(cloud).mockRejectedValue(new Error("offline"));
  mocks.setSize.mockResolvedValue({ ok: true });
  await render();

  const large = button("Choose Large (uses 2× hours)");
  expect(large?.getAttribute("aria-pressed")).toBe("false");
  await act(async () => large?.click());
  await settle();

  expect(mocks.cloud).toHaveBeenCalledTimes(2);
  expect(sizeRow()?.textContent).toMatch(/Computer sizeLarge.*Applies on next start/);
  expect(button("Choose Large (uses 2× hours)")?.getAttribute("aria-pressed")).toBe("true");
  expect(container.textContent).toContain("offline");

  await act(async () => button("Choose Large (uses 2× hours)")?.click());
  await settle();
  expect(mocks.setSize).toHaveBeenCalledOnce();
});

it("points a size above the plan to Billing without saving it", async () => {
  vi.mocked(listUserDevices).mockResolvedValue([]);
  mocks.cloud.mockResolvedValue(cloud);
  await render();
  expect(container.textContent).not.toContain("No paired computers");
  await act(async () => button("Choose Extra large (uses 4× hours)")?.click());
  expect(mocks.setSize).not.toHaveBeenCalled();
  expect(vi.mocked(Alert.alert).mock.calls.at(-1)?.[0]).toBe(
    "Your plan does not include this size.",
  );
  await act(async () =>
    lastAlertButtons()
      .find((b) => b.text === "Upgrade")
      ?.onPress?.(),
  );
  expect(mocks.push).toHaveBeenCalledWith("/billing");
});

it("alerts when a size change fails", async () => {
  vi.mocked(listUserDevices).mockResolvedValue([]);
  mocks.cloud.mockResolvedValue(cloud);
  mocks.setSize.mockRejectedValue(new Error("nope"));
  await render();
  await act(async () => button("Choose Large (uses 2× hours)")?.click());
  await settle();
  expect(Alert.alert).toHaveBeenCalledWith("Could not change computer size");
  expect(sizeRow()?.textContent).toBe("Computer sizeStandard");
  expect(button("Choose Standard")?.getAttribute("aria-pressed")).toBe("true");
  expect(mocks.cloud).toHaveBeenCalledOnce();
});
