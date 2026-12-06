// @vitest-environment jsdom

import type { ThreadScrollState } from "@rakazo/core";
import { withLiveStreamingProgress } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import type { MobileMessage, MobileSnapshot } from "../api/mobile-types";
import { ThreadScrollBehavior } from "./scroll/thread-scroll";
import { ThreadJumpAnchor } from "./thread-jump";
import { reconcileVisibleThreadSnapshot } from "./thread-snapshot";
import type { PinnedThreadWindow, ThreadJump, UnreadJumpOutcome } from "./thread-window";
import {
  applyThreadUnreadJump,
  jumpToLoadedThreadMessage,
  showLatestThread,
} from "./thread-window";

vi.mock("../api/api", () => ({ rpc: vi.fn() }));
vi.mock("../api/verified-scope", () => ({ isVerifiedScopeCurrent: () => true }));
vi.mock("../inbox/saved-chats", () => ({ liveSavedChatsScope: async () => ({}) }));

function msg(seq: number, role: "bot" | "user" = "bot", text = `msg-${seq}`): MobileMessage {
  return {
    id: `m${seq}`,
    seq,
    role,
    blocks: text ? [{ kind: "text", text }] : [],
  };
}

function mountProbe(initial: MobileSnapshot) {
  const probe = {
    jump: undefined as unknown as ThreadJump,
    snapshot: initial as MobileSnapshot | null,
    pinned: null as PinnedThreadWindow | null,
    target: null as string | null,
    anchor: new ThreadJumpAnchor(),
  };

  function Probe() {
    const [snap, setSnap] = useState<MobileSnapshot | null>(initial);
    const [, setExpandedPeerMarkers] = useState<ReadonlySet<string>>(() => new Set());
    const [, setThreadScrollState] = useState<ThreadScrollState>({
      detached: false,
      unread: false,
    });
    const pinnedAroundRef = useRef<PinnedThreadWindow | null>(null);
    const jumpScrollTarget = useRef<string | null>(null);
    const snapRef = useRef<MobileSnapshot | null>(initial);
    probe.jump = {
      pinnedAroundRef,
      jumpScrollTarget,
      jumpAnchor: useRef(probe.anchor),
      joinPinnedAfterLayout: useRef<number | null>(null),
      expandedHistoryThread: useRef<string | null>(null),
      scrollBehavior: useRef(new ThreadScrollBehavior()),
      snapRef,
      setThreadScrollState,
      commitSnap: (next: MobileSnapshot | null) => {
        snapRef.current = next;
        const visible = withLiveStreamingProgress(next, false);
        setSnap((previous) => reconcileVisibleThreadSnapshot(previous, visible));
      },
      historyEpoch: useRef(0),
      jumpGeneration: useRef(0),
      activeBotId: useRef("bot-1"),
      activeGroupId: useRef<string | undefined>(undefined),
      newerLoadFailed: useRef(false),
      pinnedScrollMetrics: useRef({ offset: 0, viewport: 0, content: 0 }),
      snapshotOrigin: useRef(null),
      setExpandedPeerMarkers,
      setShowingSaved: vi.fn(),
    };
    probe.snapshot = snap;
    probe.pinned = pinnedAroundRef.current;
    probe.target = jumpScrollTarget.current;
    return <div data-pinned={pinnedAroundRef.current ? "1" : "0"} />;
  }

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<Probe />));
  return {
    probe,
    unmount: () => {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("mobile unread jump", () => {
  it("jumps to a loaded message locally without RPC, aligns index 0 cleanly, and rejoins live via showLatest", () => {
    const initial: MobileSnapshot = {
      threadId: "t1",
      cursor: 5,
      olderCursor: null,
      run: null,
      messages: [msg(0), msg(1), msg(2)],
    };
    const { probe, unmount } = mountProbe(initial);
    try {
      let landed = false;
      act(() => {
        landed = jumpToLoadedThreadMessage(probe.jump, { botId: "bot-1", messageId: "m0" });
      });
      expect(landed).toBe(true);
      expect(rpc).not.toHaveBeenCalled();
      expect(probe.pinned).toMatchObject({ messageId: "m0", newerCursor: null });
      expect(probe.jump.expandedHistoryThread.current).toBe("t1");
      expect(probe.anchor.onMessageLayout("m0", 0, 0, 80)).toBe(0);

      act(() => {
        showLatestThread(probe.jump);
      });
      expect(probe.pinned).toBeNull();
      expect(probe.target).toBeNull();
      expect(probe.snapshot?.messages.map((m) => m.id)).toEqual(["m0", "m1", "m2"]);
    } finally {
      unmount();
    }
  });

  it("opens a cross-page unread window, probes past hidden/own runs, and keeps live SSE arrivals", async () => {
    const latest: MobileSnapshot = {
      threadId: "t1",
      cursor: 200,
      olderCursor: 150,
      run: null,
      messages: [msg(150), msg(151)],
    };
    const secondPage = deferred<{
      threadId: string;
      olderCursor: number;
      coveredThroughSeq: number;
      messages: MobileMessage[];
    }>();
    vi.mocked(rpc).mockImplementation(async (method, input) => {
      if (method === "threads/get") return structuredClone(latest) as never;
      const seq = (input as { around?: { seq?: number } }).around?.seq;
      if (seq === 10) {
        return {
          threadId: "t1",
          olderCursor: 5,
          coveredThroughSeq: 14,
          messages: [msg(5), msg(10, "user"), msg(11, "bot", "")],
        } as never;
      }
      if (seq === 15) return (await secondPage.promise) as never;
      throw new Error(`unexpected seq ${seq}`);
    });
    const { probe, unmount } = mountProbe(latest);
    try {
      let outcome: UnreadJumpOutcome = "aborted";
      const pending = applyThreadUnreadJump(probe.jump, { botId: "bot-1", readSeq: 9 }).then(
        (result) => {
          outcome = result;
        },
      );
      await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(3));
      // A live SSE message arrives while the around-page probe is in flight.
      act(() => {
        probe.jump.commitSnap({
          ...latest,
          cursor: 201,
          messages: [...latest.messages, msg(152, "bot", "Live arrival")],
        });
      });
      await act(async () => {
        secondPage.resolve({
          threadId: "t1",
          olderCursor: 10,
          coveredThroughSeq: 20,
          messages: [msg(15, "bot", "First visible reply")],
        });
        await pending;
      });
      expect(outcome).toBe("landed");
      expect(probe.pinned).toMatchObject({ messageId: "m15", newerCursor: 15 });
      expect(probe.snapshot?.olderCursor).toBe(5);
      expect(probe.snapshot?.cursor).toBe(201);
      act(() => showLatestThread(probe.jump));
      expect(probe.snapshot?.messages.map((m) => m.id)).toEqual(["m150", "m151", "m152"]);
    } finally {
      unmount();
    }
  });

  it("returns empty when no visible message exists after readSeq and aborted if historyEpoch changes", async () => {
    const latest: MobileSnapshot = {
      threadId: "t1",
      cursor: 20,
      olderCursor: null,
      run: null,
      messages: [msg(5), msg(10, "bot", "")],
    };
    vi.mocked(rpc).mockImplementation(async (method) => {
      if (method === "threads/get") return structuredClone(latest) as never;
      return {
        threadId: "t1",
        olderCursor: null,
        coveredThroughSeq: 12,
        messages: [msg(5), msg(10, "bot", "")],
      } as never;
    });
    const { probe, unmount } = mountProbe(latest);
    try {
      let outcome: UnreadJumpOutcome = "landed";
      await act(async () => {
        outcome = await applyThreadUnreadJump(probe.jump, { botId: "bot-1", readSeq: 9 });
      });
      expect(outcome).toBe("empty");
      expect(probe.pinned).toBeNull();

      const held = deferred<MobileSnapshot>();
      vi.mocked(rpc).mockImplementationOnce(() => held.promise as never);
      const pending = applyThreadUnreadJump(probe.jump, { botId: "bot-1", readSeq: 9 });
      probe.jump.historyEpoch.current += 1;
      held.resolve(latest);
      await expect(pending).resolves.toBe("aborted");
    } finally {
      unmount();
    }
  });
});
