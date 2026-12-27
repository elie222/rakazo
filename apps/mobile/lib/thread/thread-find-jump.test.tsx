// @vitest-environment jsdom
import { deferred } from "@rakazo/core/test-async";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import type { ThreadListScroll } from "./scroll/thread-list-scroll";
import { ThreadScrollBehavior } from "./scroll/thread-scroll";
import { useThreadFind } from "./thread-find";
import type { ThreadHistory } from "./thread-history";
import { useThreadSnapshot } from "./thread-history";
import { useThreadSync } from "./thread-sync";

vi.mock("../api/api", () => ({
  captureApiRequestContext: async (spaceId: string) => ({ spaceId }),
  rpc: vi.fn(),
  selectedSpaceId: () => "space-1",
}));
vi.mock("../api/api-live", () => ({ subscribeThread: () => new Promise(() => undefined) }));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../api/verified-scope", () => ({ isVerifiedScopeCurrent: () => true }));
vi.mock("../inbox/saved-chats", () => ({
  currentSavedChatsScope: () => null,
  liveSavedChatsScope: async () => ({ spaceId: "space-1" }),
  matchesSavedChat: () => true,
  readSavedThread: () => null,
  savedChatsScope: async () => null,
  savedChatTarget: () => "bot:bot-1",
  writeSavedThread: vi.fn(),
}));
vi.mock("../native/haptics", () => ({ getHapticsEnabled: () => false, hapticSuccess: vi.fn() }));
vi.mock("../platform/store-review", () => ({ noteRunCompleted: vi.fn() }));
vi.mock("../preferences/response-streaming", () => ({
  getCachedResponseStreamingEnabled: () => false,
  subscribeResponseStreaming: () => () => undefined,
}));

const messages = ["pin", "match", "latest"].map((id, index) => ({
  id,
  seq: index + 1,
  role: "bot",
  blocks: [{ kind: "text", text: id }],
}));
const chat = { botId: "bot-1", threadId: "thread-1", olderCursor: null };
const root = { current: createRoot(document.createElement("div")) };
const onArrive = vi.fn();
let history: ThreadHistory;
let sync: ReturnType<typeof useThreadSync>;
let find: ReturnType<typeof useThreadFind>;
let page: ReturnType<typeof deferred<unknown>>;

function Find() {
  const controller = useRef<AbortController | null>(null);
  find = useThreadFind(
    { botId: "bot-1" },
    (messageId) => {
      controller.current = new AbortController();
      return sync.applyMessageJump({ botId: "bot-1", messageId, onArrive }, controller.current);
    },
    () => controller.current?.abort(),
  );
  return null;
}

function Chat({ finding }: { finding: boolean }) {
  history = useThreadSnapshot(false);
  sync = useThreadSync({
    history,
    scroll: {
      behavior: useRef(new ThreadScrollBehavior()),
      setState: vi.fn(),
    } as unknown as ThreadListScroll,
    botId: "bot-1",
    readOnly: false,
    foreground: true,
    focused: true,
    sessionEpoch: 1,
    userId: "user-1",
    activeBotId: useRef<string | undefined>("bot-1"),
    activeGroupId: useRef<string | undefined>(undefined),
    readVisibleTarget: useRef<string | null>(null),
    setExpandedPeerMarkers: vi.fn(),
    setError: vi.fn(),
    onRefreshed: vi.fn(),
    refreshMentionBots: async () => undefined,
    markReadIfVisible: vi.fn(),
  });
  return finding ? <Find /> : null;
}

const show = (finding: boolean) => act(async () => root.current.render(<Chat finding={finding} />));
const arrive = () =>
  act(async () => page.resolve({ threadId: "thread-1", olderCursor: null, messages }));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  page = deferred<unknown>();
  vi.mocked(rpc).mockImplementation((async (method: string) => {
    if (method === "search/query")
      return {
        hits: [{ kind: "message", botId: "bot-1", title: "", snippet: "", messageId: "match" }],
      };
    return method === "threads/messages"
      ? page.promise
      : { ...chat, cursor: 3, run: null, messages };
  }) as never);
  root.current = createRoot(document.createElement("div"));
  await show(true);
  await act(async () => find.setQuery("match"));
  await act(async () => vi.advanceTimersByTime(200));
  expect(find.position).toBe("1/1");
});
afterEach(async () => {
  await act(async () => root.current.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("moves the chat to the match while Find stays open", async () => {
  await arrive();
  expect(history.pinnedAroundRef.current?.messageId).toBe("match");
  expect(onArrive).toHaveBeenCalledTimes(1);
});

it.each([
  ["Find closes", () => show(false)],
  ["its word changes", () => act(async () => find.setQuery("other"))],
  ["its word is emptied", () => act(async () => find.setQuery(""))],
])("leaves the chat where it is when %s before the match loads", async (_name, stop) => {
  await stop();
  await arrive();
  expect(history.pinnedAroundRef.current).toBeNull();
  expect(history.jumpAnchor.current.holds()).toBe(false);
  expect(onArrive).not.toHaveBeenCalled();
});

it("still opens a pin tapped before Find closes", async () => {
  void sync.applyMessageJump({ botId: "bot-1", messageId: "pin" });
  await show(false);
  await arrive();
  expect(history.pinnedAroundRef.current?.messageId).toBe("pin");
});
