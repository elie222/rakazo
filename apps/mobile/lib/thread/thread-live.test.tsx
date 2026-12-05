// @vitest-environment jsdom
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ThreadLiveIo } from "./thread-live-subscription";
import { useThreadLiveSubscriptionWithIo } from "./thread-live-subscription";

const ref = <T,>(current: T) => ({ current });
const refresh = vi.fn(async () => ({ threadId: "t", cursor: 3, messages: [] }) as never);
const io: ThreadLiveIo = {
  rpcHead: async () => ({ cursor: 3 }),
  rpcGet: async () => ({ threadId: "t", cursor: 3, messages: [] }) as never,
  subscribeThread: (_target, _cursor, _onEvent, signal) =>
    new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())),
  currentSessionGeneration: () => 1,
  errorText: (error) => String(error),
  getHapticsEnabled: () => false,
  hapticSuccess: () => undefined,
  noteRunCompleted: () => undefined,
};
let root: Root;
let container: HTMLDivElement;

function Live({ chatThreadId }: { chatThreadId: string }) {
  useThreadLiveSubscriptionWithIo(
    {
      botId: "bot-1",
      chatThreadId,
      foreground: true,
      focused: true,
      readOnly: false,
      sessionEpoch: 0,
      userId: "user-1",
      historyEpoch: ref(0),
      expandedHistoryThread: ref(null),
      pinnedAroundRef: ref(null),
      jumpScrollTarget: ref(null),
      jumpAnchor: ref(null as never),
      snapRef: ref(null),
      terminalRunIds: ref(new Set<string>()),
      readVisibleTarget: ref(null),
      showSavedThread: () => undefined,
      refresh,
      commitSnap: () => undefined,
      setError: () => undefined,
      refreshMentionBots: async () => undefined,
      markReadIfVisible: () => undefined,
    },
    io,
  );
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  refresh.mockClear();
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("loads the person's other chat when the bot switches between shared and private chats", async () => {
  await act(async () => root.render(<Live chatThreadId="shared-chat" />));
  await act(async () => root.render(<Live chatThreadId="shared-chat" />));
  expect(refresh).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<Live chatThreadId="private-chat" />));
  expect(refresh).toHaveBeenCalledTimes(2);
});
