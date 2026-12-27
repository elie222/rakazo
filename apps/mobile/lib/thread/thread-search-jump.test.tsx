// @vitest-environment jsdom

import type { ThreadScrollState } from "@rakazo/core";
import {
  openThreadWindow,
  signalSpaceAvailabilityChange,
  withLiveStreamingProgress,
} from "@rakazo/core";
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import type { MobileSnapshot } from "../api/mobile-types";
import { ThreadScrollBehavior } from "./scroll/thread-scroll";
import { ThreadJumpAnchor } from "./thread-jump";
import { reconcileVisibleThreadSnapshot } from "./thread-snapshot";
import type { PinnedThreadWindow } from "./thread-window";
import { applyThreadMessageJump } from "./thread-window";

vi.mock("../api/api", () => ({
  rpc: vi.fn(),
  captureApiRequestContext: async (spaceId: string) => ({
    headers: { "x-rakazo-space-id": spaceId },
  }),
}));
vi.mock("../api/verified-scope", () => ({ isVerifiedScopeCurrent: () => true }));
vi.mock("../inbox/saved-chats", () => ({
  liveSavedChatsScope: async () => ({ spaceId: "original" }),
}));

type JumpTarget = { botId?: string; groupId?: string; messageId: string };

function mountJumpProbe(
  latest: MobileSnapshot | null,
  page: unknown,
  targetKey: "botId" | "groupId",
  options: {
    rpcImpl?: (method: string, input?: unknown) => Promise<unknown>;
    savedFallback?: MobileSnapshot | null;
  } = {},
) {
  vi.mocked(rpc).mockImplementation(
    (options.rpcImpl ??
      (async (method: string) =>
        method === "threads/get" ? structuredClone(latest) : page)) as never,
  );
  const probe = {
    jump: undefined as unknown as (target: JumpTarget) => Promise<void>,
    snapshot: null as MobileSnapshot | null,
    showingSaved: false,
    pinned: null as PinnedThreadWindow | null,
    expandedPeerMarkers: new Set<string>() as ReadonlySet<string>,
    anchor: new ThreadJumpAnchor(),
  };

  function Probe() {
    const [snap, setSnap] = useState<MobileSnapshot | null>(latest);
    const [showingSaved, setShowingSaved] = useState(false);
    const [expandedPeerMarkers, setExpandedPeerMarkers] = useState<ReadonlySet<string>>(
      () => new Set(),
    );
    const [, setThreadScrollState] = useState<ThreadScrollState>({
      detached: false,
      unread: false,
    });
    const pinnedAroundRef = useRef<PinnedThreadWindow | null>(null);
    const jumpScrollTarget = useRef<string | null>(null);
    const snapRef = useRef<MobileSnapshot | null>(latest);
    const commitSnap = (next: MobileSnapshot | null) => {
      snapRef.current = next;
      const visible = withLiveStreamingProgress(next, false);
      setSnap((previous) => reconcileVisibleThreadSnapshot(previous, visible));
    };
    const jump = {
      pinnedAroundRef,
      jumpScrollTarget,
      jumpAnchor: useRef(probe.anchor),
      joinPinnedAfterLayout: useRef<number | null>(null),
      expandedHistoryThread: useRef<string | null>(null),
      scrollBehavior: useRef(new ThreadScrollBehavior()),
      snapRef,
      setThreadScrollState,
      // As the screen commits: an equal snapshot keeps the one already on screen.
      commitSnap,
      jumpGeneration: useRef(0),
      activeBotId: useRef(targetKey === "botId" ? "target-1" : undefined),
      activeGroupId: useRef(targetKey === "groupId" ? "target-1" : undefined),
      newerLoadFailed: useRef(false),
      pinnedScrollMetrics: useRef({ offset: 0, viewport: 0, content: 0 }),
      snapshotOrigin: useRef(null),
      setExpandedPeerMarkers,
      setShowingSaved,
      showSavedFallback: () => {
        if (!options.savedFallback || snapRef.current) return;
        commitSnap(options.savedFallback);
        setShowingSaved(true);
      },
    };
    probe.jump = (target) => applyThreadMessageJump(jump, target, new AbortController().signal);
    probe.snapshot = snap;
    probe.showingSaved = showingSaved;
    probe.pinned = pinnedAroundRef.current;
    probe.expandedPeerMarkers = expandedPeerMarkers;
    return (
      <div
        data-list={pinnedAroundRef.current ? "pinned" : "live"}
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
      const opened = openThreadWindow(latest, page);
      expect(opened.newerCursor).toBeNull();
      expect(reconcileVisibleThreadSnapshot(latest, opened.snapshot)).toBe(latest);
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

  it.each(["botId", "groupId"] as const)(
    "falls back to the live %s chat when the requested message no longer exists",
    async (targetKey) => {
      const latest: MobileSnapshot = {
        threadId: "thread-1",
        cursor: 1,
        olderCursor: null,
        run: null,
        messages: [{ id: "latest", seq: 1, role: "user", blocks: [{ kind: "text", text: "Hi" }] }],
      };
      const page = { threadId: latest.threadId, olderCursor: null, messages: latest.messages };
      const { probe, container, unmount } = mountJumpProbe(latest, page, targetKey);
      try {
        await act(() => probe.jump({ [targetKey]: "target-1", messageId: "deleted" }));
        expect(probe.snapshot).toEqual(latest);
        expect(probe.anchor.holds()).toBe(false);
        expect(container.querySelector('[data-list="live"]')).not.toBeNull();
      } finally {
        unmount();
      }
    },
  );

  it.each(["page", "snapshot"])(
    "reopens the requested message after a paused %s read",
    async (pausedRead) => {
      const latest: MobileSnapshot = {
        threadId: "thread-1",
        cursor: 1,
        olderCursor: null,
        run: null,
        messages: [{ id: "hit", seq: 1, role: "user", blocks: [{ kind: "text", text: "Hi" }] }],
      };
      let paused = true;
      let firstPage = true;
      const { probe, unmount } = mountJumpProbe(null, null, "botId", {
        rpcImpl: async (method) => {
          if (paused && method === "threads/get" && pausedRead === "page") return latest;
          if (method === "threads/messages" && pausedRead === "snapshot" && firstPage) {
            firstPage = false;
            throw new Error("offline");
          }
          if (paused) {
            paused = false;
            signalSpaceAvailabilityChange();
            throw Object.assign(new Error("paused"), { code: "SPACE_PAUSED", status: 403 });
          }
          return latest;
        },
      });
      try {
        await act(() => probe.jump({ botId: "target-1", messageId: "hit" }));
        expect(probe.pinned?.messageId).toBe("hit");
      } finally {
        unmount();
      }
    },
  );

  it("commits the live snapshot when threads/get succeeds but threads/messages fails", async () => {
    const latest: MobileSnapshot = {
      threadId: "thread-1",
      cursor: 1,
      olderCursor: null,
      run: null,
      messages: [{ id: "latest", seq: 1, role: "bot", blocks: [{ kind: "text", text: "Hi" }] }],
    };
    const { probe, container, unmount } = mountJumpProbe(null, null, "botId", {
      rpcImpl: async (method) => {
        if (method === "threads/get") return structuredClone(latest);
        throw new Error("around lookup failed");
      },
    });
    try {
      probe.anchor.begin("msg-1");
      await act(async () => {
        await expect(probe.jump({ botId: "target-1", messageId: "msg-1" })).rejects.toThrow(
          "around lookup failed",
        );
      });
      expect(probe.snapshot).toEqual(latest);
      expect(probe.showingSaved).toBe(false);
      expect(probe.anchor.holds()).toBe(false);
      expect(container.querySelector('[data-list="live"]')).not.toBeNull();
    } finally {
      unmount();
    }
  });

  it("falls back to the saved snapshot when a newly opened notification jump fails offline", async () => {
    const saved: MobileSnapshot = {
      threadId: "thread-1",
      cursor: 1,
      olderCursor: null,
      run: null,
      messages: [{ id: "cached", seq: 1, role: "bot", blocks: [{ kind: "text", text: "Cached" }] }],
    };
    const { probe, container, unmount } = mountJumpProbe(null, null, "botId", {
      rpcImpl: async () => {
        throw new Error("offline");
      },
      savedFallback: saved,
    });
    try {
      probe.anchor.begin("msg-1");
      await act(async () => {
        await expect(probe.jump({ botId: "target-1", messageId: "msg-1" })).rejects.toThrow(
          "offline",
        );
      });
      expect(probe.snapshot).toEqual(saved);
      expect(probe.showingSaved).toBe(true);
      expect(probe.anchor.holds()).toBe(false);
      expect(container.querySelector('[data-list="live"]')).not.toBeNull();
    } finally {
      unmount();
    }
  });

  it("gives each re-jump to the same message a distinct jumpId", async () => {
    const latest: MobileSnapshot = {
      threadId: "thread-1",
      cursor: 1,
      olderCursor: null,
      run: null,
      messages: [{ id: "msg-1", seq: 1, role: "bot", blocks: [{ kind: "text", text: "Hi" }] }],
    };
    const page = { threadId: latest.threadId, olderCursor: null, messages: latest.messages };
    const { probe, unmount } = mountJumpProbe(latest, page, "botId");
    try {
      await act(() => probe.jump({ botId: "target-1", messageId: "msg-1" }));
      const firstJumpId = probe.pinned?.jumpId;
      await act(() => probe.jump({ botId: "target-1", messageId: "msg-1" }));
      expect(probe.pinned?.jumpId).toBeGreaterThan(firstJumpId ?? 0);
    } finally {
      unmount();
    }
  });

  it.each([
    ["a reaction", "reaction", "answer"],
    ["an announcement of new bots", "announcement", "answer"],
  ])("opens the message %s is folded into", async (_name, folded, shown) => {
    const messages: MobileSnapshot["messages"] = [
      {
        id: "announcement",
        seq: 1,
        role: "bot",
        blocks: [{ kind: "child_bot", botId: "scout", name: "Scout", status: "created" }],
      },
      { id: "answer", seq: 2, role: "bot", blocks: [{ kind: "text", text: "Scout is ready." }] },
      {
        id: "reaction",
        seq: 3,
        role: "user",
        replyToMessageId: "answer",
        blocks: [{ kind: "text", text: "👍" }],
      },
    ];
    const latest = { threadId: "thread-1", cursor: 3, olderCursor: null, run: null, messages };
    const page = { threadId: "thread-1", olderCursor: null, messages: structuredClone(messages) };
    const { probe, container, unmount } = mountJumpProbe(latest, page, "botId");
    try {
      await act(() => probe.jump({ botId: "target-1", messageId: folded }));
      expect(container.querySelector(`[data-target="${shown}"]`)).not.toBeNull();
      expect(probe.pinned?.messageId).toBe(shown);
    } finally {
      unmount();
    }
  });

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
});
