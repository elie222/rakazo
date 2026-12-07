// @vitest-environment jsdom
import { flush } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BotTemplatesScreen from "../../app/(settings)/bot-templates";
import { queryClient } from "../query/query";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  templatesChanged: undefined as (() => unknown) | undefined,
}));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("../native/native", () => ({
  native: {},
  useThemedStyles: (create: () => unknown) => create(),
}));
vi.mock("../api/api", () => ({
  rpc: mocks.rpc,
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async (spaceId: string | null = "space-1") => ({
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../api/roster-signals", () => ({
  useSpaceChanges: (kind: string, onChange: () => unknown) => {
    if (kind === "botTemplates") mocks.templatesChanged = onChange;
  },
}));
vi.mock("expo-router", () => ({
  useFocusEffect: (effect: () => undefined | (() => void)) => useEffect(effect, [effect]),
  useIsFocused: () => true,
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("../../components/bots/bot-template-icon", () => ({ BotTemplateIcon: () => null }));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: () => null,
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: ({ children }: { children?: ReactNode }) => <section>{children}</section>,
  SettingsRow: ({ title }: { title: string }) => <div>{title}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View,
    ScrollView: View,
    Text: View,
    ActivityIndicator: () => <span role="status" />,
    StyleSheet: { create: (styles: unknown) => styles },
  };
});

const template = (id: string, community: boolean) => ({
  id,
  version: 1,
  name: id,
  summary: "A summary",
  sample: "Sample",
  description: "",
  instructions: "Do it.",
  skills: [],
  routines: [],
  apps: [],
  botId: null,
  community,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  queryClient.clear();
  mocks.templatesChanged = undefined;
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

it("reads the templates again when someone shares, withdraws or reviews a bot", async () => {
  mocks.rpc.mockResolvedValueOnce([template("morning", false)]);
  await act(async () => root.render(<BotTemplatesScreen />));
  await act(flush);
  expect(container.textContent).not.toContain("shared-1");

  mocks.rpc.mockResolvedValueOnce([template("morning", false), template("shared-1", true)]);
  await act(async () => {
    await mocks.templatesChanged?.();
  });
  await act(flush);

  expect(container.textContent).toContain("shared-1");
});
