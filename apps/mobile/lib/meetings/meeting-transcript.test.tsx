// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import { deferred, flush } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import MeetingTranscriptScreen from "../../app/meeting-transcript";
import { queryClient } from "../query/query";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  change: vi.fn<() => unknown>(),
  id: "meeting-fixture",
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => "space-fixture",
  captureApiRequestContext: async () => ({ apiBase: "https://app.example.test", headers: {} }),
  rpc: (method: string, input: unknown) => mocks.rpc(method, input),
}));
vi.mock("../api/roster-signals", () => ({
  useSpaceChanges: (_kind: string, change: () => unknown, enabled: boolean) => {
    mocks.change.mockImplementation(enabled ? change : () => undefined);
  },
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../appearance/appearance", () => ({ mobileTokens: () => ({}) }));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useThemedStyles: (create: () => unknown) => create(),
}));
vi.mock("../navigation/screen-header", () => ({ useScreenHeader: () => undefined }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("expo-router", () => ({
  useIsFocused: () => true,
  useLocalSearchParams: () => ({ id: mocks.id, botId: "bot-fixture" }),
  useRouter: () => ({ back: vi.fn() }),
  useFocusEffect: (effect: () => undefined | (() => void)) => useEffect(effect, [effect]),
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: ({ children }: { children: ReactNode }) => <>{children}</>,
  SettingsRow: ({ title }: { title: string }) => <button type="button">{title}</button>,
}));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("react-native", () => ({
  ActivityIndicator: ({ accessibilityLabel }: { accessibilityLabel: string }) => (
    <span role="status">{accessibilityLabel}</span>
  ),
  Alert: { alert: vi.fn() },
  Platform: {
    OS: "ios",
    select: <T,>(values: { ios?: T; default?: T }) => values.ios ?? values.default,
  },
  FlatList: ({
    data,
    keyExtractor,
    renderItem,
    ListHeaderComponent,
    ListFooterComponent,
  }: {
    data?: unknown[];
    keyExtractor: (item: unknown, index: number) => string;
    renderItem: (row: { item: unknown }) => ReactNode;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
  }) => (
    <div>
      {ListHeaderComponent}
      {data?.map((item, index) => (
        <div key={keyExtractor(item, index)}>{renderItem({ item })}</div>
      ))}
      {ListFooterComponent}
    </div>
  ),
  StyleSheet: { create: (styles: unknown) => styles },
  Text: ({
    children,
    accessibilityRole,
  }: {
    children?: ReactNode;
    accessibilityRole?: "alert";
  }) => <p role={accessibilityRole}>{children}</p>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

const fixture = {
  turns: [{ startMs: 1000, speaker: "Example speaker", text: "Example transcript text" }],
  artifactAvailable: true,
};
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  i18n.activate("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient.clear();
  mocks.rpc.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function render() {
  await act(async () => root.render(<MeetingTranscriptScreen />));
  await act(flush);
}
const alerts = () => container.querySelectorAll('[role="alert"]');
const spinner = () => container.querySelector('[role="status"]');
const retry = () =>
  [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");

it("retries the same transcript after its first read fails", async () => {
  const first = deferred<typeof fixture>();
  const second = deferred<typeof fixture>();
  mocks.rpc
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise);
  await render();
  expect(spinner()?.textContent).toBe("Loading transcript…");
  expect(retry()).toBeUndefined();

  await act(async () => first.reject(new Error("Failed to fetch")));
  await act(flush);
  expect(alerts()).toHaveLength(1);
  expect(spinner()).toBeNull();
  expect(retry()).toBeDefined();

  await act(async () => retry()?.click());
  await act(flush);
  expect(mocks.rpc.mock.calls).toEqual([
    ["meetings/transcript", { id: mocks.id }],
    ["meetings/transcript", { id: mocks.id }],
  ]);
  expect(spinner()?.textContent).toBe("Loading transcript…");
  expect(alerts()).toHaveLength(0);

  await act(async () => second.resolve(fixture));
  await act(flush);
  expect(container.textContent).toContain(fixture.turns[0]?.text);
  expect(alerts()).toHaveLength(0);
  expect(spinner()).toBeNull();
  expect(retry()).toBeUndefined();
});

it("hides sharing with the transcript when a refresh fails", async () => {
  mocks.rpc
    .mockResolvedValueOnce({ ...fixture, artifactAvailable: false })
    .mockRejectedValueOnce(new Error("Failed to fetch"));
  await render();
  expect(container.querySelector("button")).not.toBeNull();

  await act(async () => queryClient.invalidateQueries());
  await act(flush);
  expect(retry()).toBeDefined();
  expect([...container.querySelectorAll("button")]).toEqual([retry()]);
});

it("names who attended above the transcript", async () => {
  mocks.rpc.mockResolvedValue({
    ...fixture,
    attendees: [
      { name: "Example host", intervals: [] },
      { name: "Silent guest", intervals: [] },
    ],
    attendeesComplete: false,
  });
  await render();
  expect(container.textContent).toContain(
    "Attended by Example host and Silent guest and possibly others",
  );
});

it("reads again when a meeting changes during the initial read", async () => {
  const old = deferred<typeof fixture>();
  mocks.rpc.mockReturnValueOnce(old.promise).mockResolvedValue(fixture);
  await render();
  await act(async () => {
    void mocks.change();
  });
  await act(async () => old.resolve({ ...fixture, turns: [] }));
  await act(flush);
  expect(container.textContent).toContain(fixture.turns[0]?.text);
});
