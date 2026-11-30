// @vitest-environment jsdom

import { deferred } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import { subscribeThread } from "../api/api-live";
import type { MobileSnapshot } from "../api/mobile-types";
import type { ThreadListScroll } from "./scroll/thread-list-scroll";
import { ThreadScrollBehavior } from "./scroll/thread-scroll";
import type { ThreadHistory } from "./thread-history";
import { ThreadJumpAnchor } from "./thread-jump";
import { useThreadSync } from "./thread-sync";

vi.mock("../api/api", () => ({
  rpc: vi.fn(),
  selectedSpaceId: () => "space-1",
}));
vi.mock("../api/api-live", () => ({
  subscribeThread: vi.fn(),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../api/user-error", () => ({ errorText: String }));
vi.mock("../api/verified-scope", () => ({ isVerifiedScopeCurrent: () => true }));
vi.mock("../inbox/saved-chats", () => ({
  currentSavedChatsScope: () => undefined,
  liveSavedChatsScope: async () => ({ sessionGeneration: 1, selectionId: "space-1" }),
  readSavedThread: () => undefined,
  savedChatsScope: async () => undefined,
  savedChatTarget: () => "target",
  writeSavedThread: vi.fn(),
}));
vi.mock("@lingui/react/macro", () => ({ useLingui: () => ({ t: String.raw }) }));
const focusEffects = vi.hoisted(() => ({ current: [] as Array<() => () => void> }));
vi.mock("expo-router", () => ({
  useFocusEffect: (effect: () => () => void) => {
    focusEffects.current.push(effect);
  },
}));
vi.mock("../native/haptics", () => ({ getHapticsEnabled: () => false, hapticSuccess: vi.fn() }));
vi.mock("../platform/store-review", () => ({ noteRunCompleted: vi.fn() }));

type LiveEventHandler = Parameters<typeof subscribeThread>[2];
const ref = <T>(current: T) => ({ current });

/** The history state the screen would own, with the snapshot committed into snapRef. */
function fakeHistory(snapRef: { current: MobileSnapshot | null }): ThreadHistory {
  return {
    snap: null,
    composingBots: "",
    showingSaved: false,
    setShowingSaved: () => {},
    commitSnap: (next) => {
      snapRef.current = next;
    },
    clear: () => {},
    snapRef,
    terminalRunIds: ref(new Set<string>()),
    snapshotOrigin: ref(null),
    pendingSave: ref(null),
    expandedHistoryThread: ref<string | null>(null),
    historyEpoch: ref(0),
    jumpGeneration: ref(0),
    refreshGeneration: ref(0),
    pinnedAroundRef: ref(null),
    jumpScrollTarget: ref<string | null>(null),
    jumpAnchor: ref(new ThreadJumpAnchor()),
    joinPinnedAfterLayout: ref(null),
    newerLoadFailed: ref(false),
    pinnedScrollMetrics: ref({ offset: 0, viewport: 0, content: 0 }),
    loadingOlderContent: ref(false),
    loadingNewerContent: ref(false),
  };
}

const scroll = {
  behavior: ref(new ThreadScrollBehavior()),
  setState: () => {},
} as unknown as ThreadListScroll;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
  focusEffects.current.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("thread sync refresh outcomes", () => {
  it("re-reads for an owed takeover when a send-triggered refresh lands stale", async () => {
    const base = {
      botId: "bot-1",
      threadId: "thread-1",
      cursor: 10,
      olderCursor: null,
      messages: [],
      run: null,
      activeRuns: [],
    } as MobileSnapshot;
    const snapRef = ref<MobileSnapshot | null>(null);
    let reads = 0;
    const inFlight: Array<ReturnType<typeof deferred<MobileSnapshot>>> = [];
    vi.mocked(rpc).mockImplementation(async () => {
      reads += 1;
      const hold = deferred<MobileSnapshot>();
      inFlight.push(hold);
      return hold.promise as never;
    });
    let deliver: LiveEventHandler = () => {};
    vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, onEvent, signal) => {
      deliver = onEvent;
      await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    });
    function readAt(index: number) {
      const hold = inFlight[index];
      expect(hold).toBeDefined();
      if (!hold) throw new Error(`missing deferred read at ${index}`);
      return hold;
    }
    let sendRefresh: () => Promise<MobileSnapshot | undefined> = async () => undefined;
    const root = createRoot(document.createElement("div"));
    function Probe() {
      const synced = useThreadSync({
        history: fakeHistory(snapRef),
        scroll,
        botId: "bot-1",
        readOnly: false,
        foreground: true,
        focused: true,
        sessionEpoch: 1,
        userId: "user-1",
        activeBotId: ref<string | undefined>("bot-1"),
        activeGroupId: ref<string | undefined>(undefined),
        readVisibleTarget: ref<string | null>(null),
        setExpandedPeerMarkers: () => {},
        setError: () => {},
        onRefreshed: () => {},
        refreshMentionBots: async () => {},
        markReadIfVisible: () => {},
      });
      sendRefresh = synced.refresh;
      return null;
    }
    try {
      await act(async () => root.render(createElement(Probe)));
      // The chat's own load commits and starts the stream.
      await act(async () => readAt(0).resolve(base));
      expect(reads).toBe(1);
      // A takeover request naming no owner asks for a re-read, held in flight.
      deliver({ type: "computer.takeover.requested", seq: 11, runId: "run-1", payload: {} });
      await act(async () => {});
      expect(reads).toBe(2);
      // A send starts its own refresh, which supersedes the takeover one.
      await act(async () => {
        void sendRefresh().catch(() => undefined);
      });
      expect(reads).toBe(3);
      // The superseded takeover read answers late; only the newer send read counts.
      await act(async () => readAt(1).resolve(base));
      // A chat message advances the screen past the send read's snapshot, so its
      // response is discarded as stale too. The owed owner read must run again on
      // its own, with no further event arriving.
      deliver({
        type: "thread.message.created",
        seq: 12,
        botId: "bot-1",
        createdAt: "1970-01-01T00:00:00Z",
        payload: { role: "user" },
      });
      await act(async () => readAt(2).resolve(base));
      await act(async () => {});
      expect(reads).toBe(4);
      await act(async () =>
        readAt(3).resolve({
          ...base,
          cursor: 12,
          run: { id: "run-1", status: "waiting_takeover", userId: "user-2" },
          activeRuns: [{ id: "run-1", status: "waiting_takeover", userId: "user-2" }],
        } as MobileSnapshot),
      );
      expect(snapRef.current?.run?.userId).toBe("user-2");
      expect(snapRef.current?.activeRuns?.[0]?.userId).toBe("user-2");
    } finally {
      act(() => root.unmount());
    }
  });
});

/**
 * Mounts the hook with a search jump already landed on its page. The server answers
 * reads with `current` until a test replaces it, so the jump's own reads stay
 * ownerless until the boundary under test asks again.
 */
async function mountedThread({ messageId }: { messageId?: string } = {}) {
  let server: MobileSnapshot = {
    botId: "bot-1",
    threadId: "thread-1",
    cursor: 10,
    olderCursor: null,
    messages: [],
    run: null,
    activeRuns: [],
  } as MobileSnapshot;
  const named: MobileSnapshot = {
    ...server,
    cursor: 12,
    run: { id: "run-1", status: "waiting_takeover", userId: "user-2" },
    activeRuns: [{ id: "run-1", status: "waiting_takeover", userId: "user-2" }],
  } as MobileSnapshot;
  const jumpPage = {
    threadId: "thread-1",
    olderCursor: 1,
    messages: [{ id: "message-1", seq: 5, role: "user", blocks: [{ kind: "text", text: "hi" }] }],
  };
  const getCalls = () =>
    vi.mocked(rpc).mock.calls.filter(([procedure]) => procedure === "threads/get").length;
  vi.mocked(rpc).mockImplementation(
    async (procedure) => (procedure === "threads/messages" ? jumpPage : server) as never,
  );
  let deliver: LiveEventHandler = () => {};
  vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, onEvent, signal) => {
    deliver = onEvent;
    await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
  });
  const snapRef = ref<MobileSnapshot | null>(null);
  const history = fakeHistory(snapRef);
  let showLatestFn: () => void = () => {};
  const root = createRoot(document.createElement("div"));
  // Stable identities, like the screen's memoized callbacks: an unstable one would
  // re-run the subscription effect on every render and add its own resume read.
  const setExpandedPeerMarkers = () => {};
  const setError = () => {};
  const onRefreshed = () => {};
  const refreshMentionBots = async () => {};
  const markReadIfVisible = () => {};
  function Probe({ messageId }: { messageId?: string }) {
    const synced = useThreadSync({
      history,
      scroll,
      botId: "bot-1",
      readOnly: false,
      foreground: true,
      focused: true,
      sessionEpoch: 1,
      userId: "user-1",
      messageId,
      activeBotId: ref<string | undefined>("bot-1"),
      activeGroupId: ref<string | undefined>(undefined),
      readVisibleTarget: ref<string | null>(null),
      setExpandedPeerMarkers,
      setError,
      onRefreshed,
      refreshMentionBots,
      markReadIfVisible,
    });
    showLatestFn = synced.showLatest;
    return null;
  }
  await act(async () => root.render(createElement(Probe, { messageId })));
  const takeover = () =>
    act(async () => {
      deliver({ type: "computer.takeover.requested", seq: 11, runId: "run-1", payload: {} });
    });
  return {
    history,
    snapRef,
    getCalls,
    named,
    takeover,
    server: (next: MobileSnapshot) => {
      server = next;
    },
    showLatest: () => act(async () => showLatestFn()),
    leaveJump: () => act(async () => root.render(createElement(Probe, {}))),
    flush: () => act(async () => {}),
    unmount: () => act(() => root.unmount()),
  };
}

describe("thread sync jump boundaries", () => {
  it("re-asks an owed takeover owner read when the pinned page rejoins the live thread", async () => {
    const thread = await mountedThread({ messageId: "message-1" });
    try {
      expect(thread.history.jumpScrollTarget.current).toBe("message-1");
      expect(thread.history.expandedHistoryThread.current).toBe("thread-1");
      expect(thread.getCalls()).toBe(2);
      // A legacy request lands while the jump is on screen. The jump's guard skips
      // the re-read and the coalescer does not hold the request for later, so the
      // owner stays unknown until the chat rejoins the live thread.
      await thread.takeover();
      await thread.flush();
      expect(thread.getCalls()).toBe(2);
      expect(thread.snapRef.current?.run?.userId).toBeUndefined();
      thread.server(thread.named);
      await thread.showLatest();
      expect(thread.getCalls()).toBe(3);
      expect(thread.snapRef.current?.run?.userId).toBe("user-2");
      expect(thread.history.jumpScrollTarget.current).toBeNull();
      // The fresh snapshot settled the read: rejoining again asks for nothing.
      await thread.showLatest();
      expect(thread.getCalls()).toBe(3);
    } finally {
      await thread.unmount();
    }
  });

  it("re-asks an owed takeover owner read when a search jump ends", async () => {
    const thread = await mountedThread({ messageId: "message-1" });
    try {
      await thread.takeover();
      await thread.flush();
      expect(thread.getCalls()).toBe(2);
      expect(thread.snapRef.current?.run?.userId).toBeUndefined();
      thread.server(thread.named);
      await thread.leaveJump();
      expect(thread.getCalls()).toBe(3);
      expect(thread.snapRef.current?.run?.userId).toBe("user-2");
      expect(thread.history.jumpScrollTarget.current).toBeNull();
      expect(thread.history.pinnedAroundRef.current).toBeNull();
      expect(thread.history.expandedHistoryThread.current).toBeNull();
    } finally {
      await thread.unmount();
    }
  });

  it("keeps the safety net off while earlier history is open, even for an owed takeover read", async () => {
    vi.useFakeTimers();
    const thread = await mountedThread();
    try {
      expect(thread.getCalls()).toBe(1);
      // The member opens earlier history, then a legacy request lands. The live
      // path re-reads with history open; every answer lands behind the event, so
      // the bounded stale rechecks stop while the owner read stays owed.
      thread.history.expandedHistoryThread.current = "thread-1";
      await thread.takeover();
      await thread.flush();
      await thread.flush();
      expect(thread.getCalls()).toBe(4);
      // The safety net's one tick must skip while history stays open: no timed
      // polling takes over where the event-driven path left off.
      let cancel: (() => void) | undefined;
      await act(async () => {
        const effect = focusEffects.current.at(-1);
        cancel = effect?.();
      });
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(thread.getCalls()).toBe(4);
      // With the live thread back on screen the same tick reads again.
      thread.history.expandedHistoryThread.current = null;
      await act(async () => {
        cancel?.();
        const effect = focusEffects.current.at(-1);
        if (effect) effect();
      });
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(thread.getCalls()).toBe(5);
    } finally {
      await thread.unmount();
    }
  });
});
