// @vitest-environment jsdom
import { notifyManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { queryClient } from "../../lib/query/query";
import { SpecialMessageCard } from "./special-message-card";

const mocks = vi.hoisted(() => {
  (globalThis as { __DEV__?: boolean }).__DEV__ = false;
  return { rpc: vi.fn(), alert: vi.fn() };
});
vi.mock("../../lib/api/api", () => ({
  rpc: mocks.rpc,
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => "space-1",
  captureApiRequestContext: async (spaceId: string | null = "space-1") => ({
    apiBase: "https://app.example.test",
    sessionGeneration: 1,
    headers: spaceId ? { "x-rakazo-space-id": spaceId } : {},
  }),
}));
vi.mock("expo-secure-store", () => ({}));
vi.mock("../../lib/api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../../lib/api/user-error", () => ({
  errorText: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
vi.mock("../../lib/platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../../lib/thread/thread-read-only", () => ({ useThreadReadOnly: () => false }));
vi.mock("../../lib/native/native", () => ({
  useResolvedAppearance: () => "light",
}));
vi.mock("expo-router", () => ({
  useFocusEffect: (callback: () => undefined | (() => void)) => {
    useEffect(() => callback(), [callback]);
  },
}));
vi.mock("@rakazo/chat-ui/native", () => ({
  ChatMarkdown: () => null,
  useNativeLinkConfirm: () => vi.fn(),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children?: ReactNode }) => children ?? null },
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => true,
  useSharedValue: (value: number) => ({ value }),
  withTiming: (value: number) => value,
}));
vi.mock("../native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../native/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button type="button" data-testid="stop-helper" onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../messages/bot-mention", () => ({ BotMention: () => null }));
vi.mock("react-native", async () => {
  const React = await import("react");
  return {
    Alert: { alert: mocks.alert },
    Appearance: { getColorScheme: () => "light", addChangeListener: () => ({ remove: () => {} }) },
    Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
      React.createElement("div", { onClick: onPress }, children),
    Text: ({ children }: { children?: ReactNode }) => React.createElement("span", null, children),
    View: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  };
});

let host: HTMLDivElement | undefined;
let root: Root | undefined;

beforeEach(() => {
  notifyManager.setNotifyFunction((fn) => fn());
  mocks.rpc.mockReset();
  mocks.alert.mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  if (root) {
    const closing = root;
    root = undefined;
    await act(async () => {
      closing.unmount();
    });
  }
  host?.remove();
  host = undefined;
  queryClient.clear();
});

it("alerts when stopping a running subagent fails", async () => {
  mocks.rpc.mockRejectedValueOnce(new Error("Could not reach server"));
  await act(async () => {
    root!.render(
      <SpecialMessageCard
        special={{
          kind: "subagent",
          agentId: "agent-1",
          name: "Researcher",
          task: "Check logs",
          status: "running",
        }}
        actionProps={{} as never}
        bots={[]}
        onOpenBot={vi.fn()}
        stopHelper={{ botId: "bot-1", messageId: "msg-1" }}
      />,
    );
  });

  await act(async () => {
    host!.querySelector<HTMLButtonElement>('[data-testid="stop-helper"]')!.click();
    await Promise.resolve();
  });

  expect(mocks.rpc).toHaveBeenCalledWith(
    "threads/stopHelper",
    { botId: "bot-1", messageId: "msg-1" },
    expect.objectContaining({ requestContext: expect.any(Object) }),
  );
  expect(mocks.alert).toHaveBeenCalledWith("Could not stop", "Could not reach server");
});
