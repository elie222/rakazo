// @vitest-environment jsdom

import { deferred } from "@rakazo/core/test-async";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import { subscribeThread } from "../api/api-live";
import type { MobileSnapshot } from "../api/mobile-types";
import type { ThreadListScroll } from "./scroll/thread-list-scroll";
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
vi.mock("expo-router", () => ({ useFocusEffect: () => {} }));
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
  behavior: ref(null),
  setState: () => {},
} as unknown as ThreadListScroll;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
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
