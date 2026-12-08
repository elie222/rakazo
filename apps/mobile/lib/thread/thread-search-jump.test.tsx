// @vitest-environment jsdom

import type { ThreadScrollState } from "@rakazo/core";
import { createThreadView, openJumpedWindow, withLiveStreamingProgress } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import type { MobileSnapshot } from "../api/mobile-types";
import { ThreadScrollBehavior } from "./scroll/thread-scroll";
import type { MobileThreadView } from "./thread-history";
import { ThreadJumpAnchor } from "./thread-jump";
import { reconcileVisibleThreadSnapshot } from "./thread-snapshot";
import type { PinnedScrollTarget } from "./thread-window";
import { applyThreadMessageJump, showLatestThread } from "./thread-window";

vi.mock("../api/api", () => ({ rpc: vi.fn() }));
vi.mock("../api/verified-scope", () => ({ isVerifiedScopeCurrent: () => true }));
vi.mock("../inbox/saved-chats", () => ({ liveSavedChatsScope: async () => ({}) }));

type JumpTarget = { botId?: string; groupId?: string; messageId: string };

function mountJumpProbe(latest: MobileSnapshot, page: unknown, targetKey: "botId" | "groupId") {
  vi.mocked(rpc).mockImplementation(
    async (method) => (method === "threads/get" ? structuredClone(latest) : page) as never,
  );
  const probe = {
    jump: undefined as unknown as (target: JumpTarget) => Promise<boolean>,
    showLatest: undefined as unknown as () => void,
    view: null as MobileThreadView | null,
    snapshot: null as MobileSnapshot | null,
    expandedPeerMarkers: new Set<string>() as ReadonlySet<string>,
    anchor: new ThreadJumpAnchor(),
  };

  function Probe() {
    const initialView = createThreadView(latest, "live");
    const [view, setView] = useState<MobileThreadView | null>(initialView);
    const [expandedPeerMarkers, setExpandedPeerMarkers] = useState<ReadonlySet<string>>(
      () => new Set(),
    );
    const [, setThreadScrollState] = useState<ThreadScrollState>({
      detached: false,
      unread: false,
    });
    const pinnedScrollTarget = useRef<PinnedScrollTarget | null>(null);
    const jumpScrollTarget = useRef<string | null>(null);
    const viewRef = useRef<MobileThreadView | null>(initialView);
    const historyEpoch = useRef(0);
    const jumpGeneration = useRef(0);
    const jump = {
      pinnedScrollTarget,
      jumpScrollTarget,
      jumpAnchor: useRef(probe.anchor),
      joinPinnedAfterLayout: useRef<number | null>(null),
      scrollBehavior: useRef(new ThreadScrollBehavior()),
      viewRef,
      setThreadScrollState,
      // As the screen commits: an equal snapshot keeps the one already on screen.
      commitView: (next: MobileThreadView | null) => {
        viewRef.current = next;
        if (!next) {
          setView(null);
          return;
        }
        const visible = withLiveStreamingProgress(next.live, false) ?? next.live;
        setView((previous) => {
          const reconciled =
            reconcileVisibleThreadSnapshot(previous?.live ?? null, visible) ?? visible;
          if (
            previous &&
            previous.live === reconciled &&
            previous.source === next.source &&
            previous.expandedHistory === next.expandedHistory &&
            previous.jumpedWindow === next.jumpedWindow
          ) {
            return previous;
          }
          return { ...next, live: reconciled };
        });
      },
      historyEpoch,
      jumpGeneration,
      activeBotId: useRef(targetKey === "botId" ? "target-1" : undefined),
      activeGroupId: useRef(targetKey === "groupId" ? "target-1" : undefined),
      newerLoadFailed: useRef(false),
      pinnedScrollMetrics: useRef({ offset: 0, viewport: 0, content: 0 }),
      snapshotOrigin: useRef(null),
      setExpandedPeerMarkers,
    };
    probe.jump = (target) => applyThreadMessageJump(jump, target);
    probe.showLatest = () => showLatestThread(jump);
    probe.view = view;
    probe.snapshot = view?.live ?? null;
    probe.expandedPeerMarkers = expandedPeerMarkers;
    return (
      <div
        data-list={pinnedScrollTarget.current ? "pinned" : "live"}
        data-target={jumpScrollTarget.current}
      />
    );
  }

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<Probe />));
  return {
    probe,
    container,
    unmount: () => {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

describe("mobile search jump", () => {
  it.each(["botId", "groupId"] as const)(
    "publishes jumps within an unchanged, already-loaded %s thread",
    async (targetKey) => {
      const latest: MobileSnapshot = {
        threadId: "thread-1",
        cursor: 2,
        olderCursor: null,
        run: null,
        messages: [1, 2].map((seq) => ({
          id: `message-${seq}`,
          seq,
          role: "user",
          blocks: [{ kind: "text", text: `Message ${seq}` }],
        })),
      };
      const page = {
        threadId: latest.threadId,
        olderCursor: latest.olderCursor,
        messages: structuredClone(latest.messages),
      };
      const opened = openJumpedWindow(createThreadView(latest, "live"), page);
      expect(opened.jumpedWindow).toBeNull();
      expect(reconcileVisibleThreadSnapshot(latest, opened.live)).toBe(latest);
      const { probe, container, unmount } = mountJumpProbe(latest, page, targetKey);
      try {
        expect(container.querySelector('[data-list="live"]')).not.toBeNull();
        for (const seq of [1, 2]) {
          await act(() => probe.jump({ [targetKey]: "target-1", messageId: `message-${seq}` }));
          expect(probe.snapshot).toBe(latest);
          expect(container.querySelector('[data-list="pinned"]')?.getAttribute("data-target")).toBe(
            `message-${seq}`,
          );
          expect(probe.anchor.onMessageLayout(`message-${seq}`, 200, seq - 1, 24)).toBe(176);
        }
        expect(probe.expandedPeerMarkers.size).toBe(0);
      } finally {
        unmount();
      }
    },
  );

  it("expands the peer marker a jumped-to reply folds under", async () => {
    const latest: MobileSnapshot = {
      threadId: "thread-1",
      cursor: 3,
      olderCursor: null,
      run: null,
      messages: [
        {
          id: "received",
          seq: 1,
          role: "bot",
          runId: "run-peer",
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: "writer",
              fromBotName: "Writer",
              text: "Done.",
            },
          ],
        },
        {
          id: "reply",
          seq: 2,
          role: "bot",
          runId: "run-peer",
          blocks: [{ kind: "text", text: "Update from Writer: Done." }],
        },
        { id: "answer", seq: 3, role: "user", blocks: [{ kind: "text", text: "Thanks" }] },
      ],
    };
    const page = {
      threadId: latest.threadId,
      olderCursor: latest.olderCursor,
      messages: structuredClone(latest.messages),
    };
    const { probe, container, unmount } = mountJumpProbe(latest, page, "botId");
    try {
      await act(() => probe.jump({ botId: "target-1", messageId: "reply" }));
      expect(probe.expandedPeerMarkers).toEqual(new Set(["received"]));
      expect(container.querySelector('[data-list="pinned"]')?.getAttribute("data-target")).toBe(
        "reply",
      );
    } finally {
      unmount();
    }
  });

  it("preserves newer live state on stale get and lets showLatestThread cancel an in-flight jump", async () => {
    const newerLive: MobileSnapshot = {
      threadId: "thread-1",
      cursor: 8,
      olderCursor: 10,
      run: null,
      messages: [
        { id: "m10", seq: 10, role: "user", blocks: [{ kind: "text", text: "10" }] },
        { id: "m11", seq: 11, role: "bot", blocks: [{ kind: "text", text: "11" }] },
      ],
    };
    const staleSnap: MobileSnapshot = {
      ...newerLive,
      cursor: 4,
      messages: [newerLive.messages[0]!],
    };
    const jumpedPage = {
      threadId: "thread-1",
      olderCursor: 1,
      coveredThroughSeq: 3,
      messages: [{ id: "m2", seq: 2, role: "user", blocks: [{ kind: "text", text: "2" }] }],
    };
    const { probe, container, unmount } = mountJumpProbe(newerLive, jumpedPage, "botId");
    try {
      vi.mocked(rpc).mockImplementation(
        async (method) => (method === "threads/get" ? staleSnap : jumpedPage) as never,
      );
      await act(() => probe.jump({ botId: "target-1", messageId: "m2" }));
      expect(probe.snapshot).toBe(newerLive);
      expect(probe.view?.jumpedWindow?.messages.map((m) => m.id)).toEqual(["m2"]);

      // Leaving to latest resets the jumped window and cancels any in-flight jump.
      act(() => probe.showLatest());
      expect(container.querySelector('[data-list="live"]')).not.toBeNull();
      const pendingPage = deferred<unknown>();
      vi.mocked(rpc).mockImplementation(
        async (method) => (method === "threads/get" ? staleSnap : pendingPage.promise) as never,
      );
      let inFlight!: Promise<boolean>;
      act(() => {
        inFlight = probe.jump({ botId: "target-1", messageId: "m2" });
      });
      await act(flush);
      act(() => probe.showLatest());
      pendingPage.resolve(jumpedPage);
      await act(() => inFlight);
      expect(container.querySelector('[data-list="live"]')).not.toBeNull();
      expect(probe.view?.jumpedWindow).toBeNull();
    } finally {
      unmount();
    }
  });

  it("retries snapshot read once when around page is ahead of snapshot, and avoids pinning if still missing", async () => {
    const olderSnap: MobileSnapshot = {
      threadId: "thread-1",
      cursor: 2,
      olderCursor: null,
      run: null,
      messages: [
        { id: "m1", seq: 1, role: "user", blocks: [{ kind: "text", text: "1" }] },
        { id: "m2", seq: 2, role: "bot", blocks: [{ kind: "text", text: "2" }] },
      ],
    };
    const caughtUpSnap: MobileSnapshot = {
      threadId: "thread-1",
      cursor: 12,
      olderCursor: 10,
      run: null,
      messages: [
        { id: "m10", seq: 10, role: "user", blocks: [{ kind: "text", text: "10" }] },
        { id: "m11", seq: 11, role: "bot", blocks: [{ kind: "text", text: "11" }] },
      ],
    };
    const aheadPage = {
      threadId: "thread-1",
      olderCursor: 10,
      coveredThroughSeq: 11,
      messages: [{ id: "m10", seq: 10, role: "user", blocks: [{ kind: "text", text: "10" }] }],
    };

    const first = mountJumpProbe(olderSnap, aheadPage, "botId");
    try {
      let getCount = 0;
      vi.mocked(rpc).mockImplementation(async (method) => {
        if (method === "threads/get") return (getCount++ === 0 ? olderSnap : caughtUpSnap) as never;
        return aheadPage as never;
      });
      await act(() => first.probe.jump({ botId: "target-1", messageId: "m10" }));
      expect(getCount).toBe(2);
      expect(
        first.container.querySelector('[data-list="pinned"]')?.getAttribute("data-target"),
      ).toBe("m10");
    } finally {
      first.unmount();
    }

    const second = mountJumpProbe(olderSnap, aheadPage, "botId");
    try {
      let getCount = 0;
      vi.mocked(rpc).mockImplementation(async (method) => {
        if (method === "threads/get") {
          getCount += 1;
          return olderSnap as never;
        }
        return aheadPage as never;
      });
      await act(() => second.probe.jump({ botId: "target-1", messageId: "m10" }));
      expect(getCount).toBe(2);
      expect(second.container.querySelector('[data-list="live"]')).not.toBeNull();
      expect(second.container.querySelector('[data-list="pinned"]')).toBeNull();
    } finally {
      second.unmount();
    }
  });
});
