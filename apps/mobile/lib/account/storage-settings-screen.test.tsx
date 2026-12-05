// @vitest-environment jsdom
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import StorageSettings from "../../app/(settings)/storage";
import { queryClient } from "../query/query";

const mocks = vi.hoisted(() => ({
  breakdown: vi.fn(),
  usage: vi.fn(),
  remove: vi.fn(),
  alert: vi.fn(),
}));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("expo-router", () => ({
  useFocusEffect: (callback: () => undefined | (() => void)) => {
    useEffect(() => callback(), [callback]);
  },
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async () => ({
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: { "x-rakazo-space-id": "space-1" },
  }),
  rpc: (method: string, input: unknown) => {
    if (method === "usage/storageBreakdown") return mocks.breakdown();
    if (method === "usage/storage") return mocks.usage();
    if (method === "usage/removeStoredFile") return mocks.remove(input);
    throw new Error(`Unexpected ${method}`);
  },
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../../components/ui/load-failure", () => ({
  LoadFailure: ({ message }: { message: string }) => <p role="alert">{message}</p>,
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: ({
    label,
    footer,
    children,
  }: {
    label?: string;
    footer?: string;
    children?: ReactNode;
  }) => (
    <section>
      {label ? <h3>{label}</h3> : null}
      {children}
      {footer ? <small>{footer}</small> : null}
    </section>
  ),
  SettingsRow: ({
    title,
    detail,
    value,
    onPress,
  }: {
    title: string;
    detail?: string;
    value?: string;
    onPress?: () => void;
  }) =>
    onPress ? (
      <button type="button" onClick={onPress}>
        {title}|{detail}|{value}
      </button>
    ) : (
      <p>
        {title}|{detail}|{value}
      </p>
    ),
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View,
    ScrollView: View,
    Alert: { alert: mocks.alert },
    StyleSheet: { create: (styles: unknown) => styles },
  };
});

notifyManager.setScheduler((callback) => callback());

const breakdown = {
  homeBytes: 0,
  bots: [{ botId: "b1", name: "Ada", bytes: 2048, files: 2 }],
  files: [{ id: "f1", name: "report.pdf", botId: "b1", bytes: 1024, versions: 3 }],
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient.clear();
  mocks.breakdown.mockResolvedValue(breakdown);
  mocks.usage.mockResolvedValue({ usedBytes: 2048, limitBytes: 30 * 1024 ** 3 });
  mocks.remove.mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function render() {
  await act(async () => root.render(<StorageSettings />));
  await act(async () => vi.advanceTimersByTimeAsync(0));
}

it("hides computer files when they are empty and marks bot totals as not deletable", async () => {
  await render();
  expect(container.textContent).toContain("Totals only. Delete files under Largest files.");
  expect(container.textContent).not.toContain("Computer files and browser data");
  expect(container.textContent).toContain("Ada|");
  expect(container.textContent).not.toContain("{used}");
  expect(container.textContent).toContain("2 KB of 30 GB used");
});

it("keeps computer files with a can't-delete label when they are counted", async () => {
  mocks.breakdown.mockResolvedValue({ ...breakdown, homeBytes: 4096 });
  await render();
  expect(container.textContent).toContain("Computer files and browser data|Can't be deleted here|");
  const buttons = [...container.querySelectorAll("button")];
  expect(buttons.some((b) => b.textContent?.includes("Computer files"))).toBe(false);
});

it("deletes a file only after the confirmation", async () => {
  await render();
  const row = [...container.querySelectorAll("button")].find((b) =>
    b.textContent?.startsWith("report.pdf"),
  );
  await act(async () => row?.click());
  expect(mocks.remove).not.toHaveBeenCalled();
  const buttons = mocks.alert.mock.calls[0]?.[2] as Array<{ text: string; onPress?: () => void }>;
  expect(mocks.alert.mock.calls[0]?.[1]).toContain("all 3 versions");
  await act(async () => buttons.find((b) => b.text === "Delete")?.onPress?.());
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(mocks.remove).toHaveBeenCalledWith({ artifactId: "f1" });
});
