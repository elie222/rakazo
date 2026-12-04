// @vitest-environment jsdom
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useThreadLiveSubscription } from "./thread-live";

vi.mock("../api/api", () => ({ rpc: vi.fn() }));
vi.mock("../api/api-live", () => ({
  subscribeThread: (_target: unknown, _cursor: number, _onEvent: unknown, signal: AbortSignal) =>
    new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../native/haptics", () => ({ getHapticsEnabled: () => false, hapticSuccess: vi.fn() }));
vi.mock("../platform/store-review", () => ({ noteRunCompleted: vi.fn() }));

const ref = <T,>(current: T) => ({ current });
const refresh = vi.fn(async () => ({ threadId: "t", cursor: 3, messages: [] }) as never);
let root: Root;
let container: HTMLDivElement;

function Live({ chatThreadId }: { chatThreadId: string }) {
  useThreadLiveSubscription({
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
  });
  return null;
}

beforeEach(() => {
  refresh.mockClear();
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

it("loads the person's other chat when the bot switches between shared and private chats", async () => {
  await act(async () => root.render(<Live chatThreadId="shared-chat" />));
  await act(async () => root.render(<Live chatThreadId="shared-chat" />));
  expect(refresh).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<Live chatThreadId="private-chat" />));
  expect(refresh).toHaveBeenCalledTimes(2);
});
