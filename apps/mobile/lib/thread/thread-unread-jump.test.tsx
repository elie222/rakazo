// @vitest-environment jsdom

import type { ThreadScrollState, UnreadJumpOutcome, UnreadJumpProgress } from "@rakazo/core";
import { withLiveStreamingProgress } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { MobileMessage, MobileSnapshot } from "../api/mobile-types";
import type { SavedChatsScope } from "../inbox/saved-chats";
import { ThreadScrollBehavior } from "./scroll/thread-scroll";
import { ThreadJumpAnchor } from "./thread-jump";
import { reconcileVisibleThreadSnapshot } from "./thread-snapshot";
import type { PinnedThreadWindow, ThreadJump, ThreadUnreadJumpDeps } from "./thread-unread-jump";
import {
  jumpToLoadedThreadMessage,
  runThreadUnreadJump,
  showLatestThread,
} from "./thread-unread-jump";

const testScope: SavedChatsScope = {
  apiBase: "https://example.test",
  userId: "user-1",
  spaceId: "space-1",
  sessionGeneration: 1,
  selectionId: null,
  namespace: "ns",
};

function msg(seq: number, role: "bot" | "user" = "bot", text = `msg-${seq}`): MobileMessage {
  return {
    id: `m${seq}`,
    seq,
    role,
    blocks: text ? [{ kind: "text", text }] : [],
  };
}

function makeDeps(overrides: Partial<ThreadUnreadJumpDeps> = {}): ThreadUnreadJumpDeps {
  return {
    getLiveScope: async () => testScope,
    isScopeCurrent: () => true,
    fetchSnapshot: vi.fn(),
    fetchAround: vi.fn(),
    ...overrides,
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
      unreadJumpProgress: useRef<UnreadJumpProgress<MobileSnapshot> | null>(null),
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

describe("mobile unread jump", () => {
  it("jumps to a loaded message locally without network calls, aligns index 0 cleanly, and rejoins live via showLatest", () => {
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
    const fetchSnapshot = vi.fn(async () => structuredClone(latest));
    const fetchAround = vi.fn(
      async (_target: { botId?: string; groupId?: string }, seq: number) => {
        if (seq === 10) {
          return {
            threadId: "t1",
            olderCursor: 5,
            coveredThroughSeq: 14,
            messages: [msg(5), msg(10, "user"), msg(11, "bot", "")],
          };
        }
        if (seq === 15) return await secondPage.promise;
        throw new Error(`unexpected seq ${seq}`);
      },
    );
    const deps = makeDeps({ fetchSnapshot, fetchAround });
    const { probe, unmount } = mountProbe(latest);
    try {
      let outcome: UnreadJumpOutcome = "aborted";
      const pending = runThreadUnreadJump(probe.jump, { botId: "bot-1", readSeq: 9 }, deps).then(
        (result) => {
          outcome = result;
        },
      );
      await vi.waitFor(() => expect(fetchAround).toHaveBeenCalledTimes(2));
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

  it("skips locally dismissed choice messages when resolving the first unread row", async () => {
    const latest: MobileSnapshot = {
      threadId: "t1",
      cursor: 100,
      olderCursor: 80,
      run: null,
      messages: [msg(80), msg(81)],
    };
    const dismissedChoice: MobileMessage = {
      id: "m10",
      seq: 10,
      role: "bot",
      blocks: [
        { kind: "choice", question: "Pick one", options: [{ id: "a", letter: "A", label: "A" }] },
      ],
    };
    const deps = makeDeps({
      fetchSnapshot: async () => structuredClone(latest),
      fetchAround: async () => ({
        threadId: "t1",
        olderCursor: 5,
        coveredThroughSeq: 12,
        messages: [msg(5), dismissedChoice, msg(11, "bot", "Visible unread")],
      }),
    });
    const { probe, unmount } = mountProbe(latest);
    try {
      let outcome: UnreadJumpOutcome = "aborted";
      await act(async () => {
        outcome = await runThreadUnreadJump(
          probe.jump,
          {
            botId: "bot-1",
            readSeq: 9,
            dismissedChoiceQuestions: new Map([["m10", new Set(["Pick one"])]]),
          },
          deps,
        );
      });
      expect(outcome).toBe("landed");
      expect(probe.pinned?.messageId).toBe("m11");
    } finally {
      unmount();
    }
  });

  it("preserves progress on exhausted probes and resumes on the next jump without dismissing early", async () => {
    const latest: MobileSnapshot = {
      threadId: "t1",
      cursor: 100,
      olderCursor: 80,
      run: null,
      messages: [msg(80), msg(81)],
    };
    const fetchAround = vi.fn(
      async (_target: { botId?: string; groupId?: string }, seq: number) => {
        if (seq === 10) {
          return {
            threadId: "t1",
            olderCursor: 5,
            coveredThroughSeq: 19,
            messages: [msg(5), msg(10, "user")],
          };
        }
        if (seq === 20) {
          return {
            threadId: "t1",
            olderCursor: 10,
            coveredThroughSeq: 29,
            messages: [msg(20, "user")],
          };
        }
        return {
          threadId: "t1",
          olderCursor: 20,
          coveredThroughSeq: 39,
          messages: [msg(30, "bot", "Unread past probe budget")],
        };
      },
    );
    const deps = makeDeps({ fetchSnapshot: async () => structuredClone(latest), fetchAround });
    const { probe, unmount } = mountProbe(latest);
    try {
      let firstOutcome: UnreadJumpOutcome = "aborted";
      await act(async () => {
        firstOutcome = await runThreadUnreadJump(
          probe.jump,
          { botId: "bot-1", readSeq: 9, maxProbes: 1 },
          deps,
        );
      });
      expect(firstOutcome).toBe("exhausted");
      expect(probe.pinned).toBeNull();
      expect(probe.jump.unreadJumpProgress?.current?.nextProbeSeq).toBe(30);

      let secondOutcome: UnreadJumpOutcome = "aborted";
      await act(async () => {
        secondOutcome = await runThreadUnreadJump(
          probe.jump,
          { botId: "bot-1", readSeq: 9, maxProbes: 1 },
          deps,
        );
      });
      expect(secondOutcome).toBe("landed");
      expect(probe.pinned).toMatchObject({ messageId: "m30", newerCursor: 30 });
      expect(probe.snapshot?.olderCursor).toBe(5);
      expect(probe.jump.unreadJumpProgress?.current).toBeNull();
      expect(fetchAround.mock.calls.map(([, seq]) => seq)).toEqual([10, 20, 30]);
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
    const deps = makeDeps({
      fetchSnapshot: async () => structuredClone(latest),
      fetchAround: async () => ({
        threadId: "t1",
        olderCursor: null,
        coveredThroughSeq: 12,
        messages: [msg(5), msg(10, "bot", "")],
      }),
    });
    const { probe, unmount } = mountProbe(latest);
    try {
      let outcome: UnreadJumpOutcome = "landed";
      await act(async () => {
        outcome = await runThreadUnreadJump(probe.jump, { botId: "bot-1", readSeq: 9 }, deps);
      });
      expect(outcome).toBe("empty");
      expect(probe.pinned).toBeNull();

      const held = deferred<MobileSnapshot>();
      const pending = runThreadUnreadJump(
        probe.jump,
        { botId: "bot-1", readSeq: 9 },
        makeDeps({ fetchSnapshot: () => held.promise }),
      );
      probe.jump.historyEpoch.current += 1;
      held.resolve(latest);
      await expect(pending).resolves.toBe("aborted");
    } finally {
      unmount();
    }
  });
});
