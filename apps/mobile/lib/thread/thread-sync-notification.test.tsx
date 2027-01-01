// @vitest-environment ctrl-dom

import type { ThreadScrollState } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { act, createElement, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import { subscribeThread } from "../api/api-live";
import type { MobileSnapshot } from "../api/mobile-types";
import { peekSavedThread, writeSavedThread } from "../inbox/saved-chats";
import { notifyNotificationThreadOpened } from "../notifications/notification-open";
import { notifyConversationCleared } from "./conversation-cleared";
import type { ThreadListScroll } from "./scroll/thread-list-scroll";
import { ThreadScrollBehavior } from "./scroll/thread-scroll";
import type { ThreadHistory } from "./thread-history";
import { useThreadSnapshot } from "./thread-history";
import { useThreadSync } from "./thread-sync";

vi.mock("../api/api", () => ({
  captureApiRequestContext: async (spaceId: string) => ({ spaceId }),
  rpc: vi.fn(),
  selectedSpaceId: () => "space-1",
}));
vi.mock("../api/api-live", () => ({
  subscribeThread: vi.fn(),
}));
vi.mock("../api/session", () => ({
  currentSessionGeneration: () => 1,
}));
vi.mock("../api/user-error", () => ({
  errorText: (err: unknown, fallback?: string) =>
    err instanceof Error ? err.message : (fallback ?? "error"),
}));
vi.mock("../api/verified-scope", () => ({
  isVerifiedScopeCurrent: () => true,
}));
vi.mock("../inbox/saved-chats", () => ({
  currentSavedChatsScope: () => null,
  liveSavedChatsScope: async () => ({
    apiBase: "https://app.example.test",
    userId: "user-1",
    spaceId: "space-1",
    sessionGeneration: 1,
    selectionId: "space-1",
    namespace: "ns",
  }),
  matchesSavedChat: () => true,
  peekSavedThread: vi.fn(() => null),
  readSavedThread: () => null,
  savedChatsScope: async () => null,
  savedChatTarget: (target: { botId?: string; groupId?: string }) =>
    target.groupId ? `group:${target.groupId}` : `bot:${target.botId}`,
  writeSavedThread: vi.fn(),
}));
vi.mock("../native/haptics", () => ({
  getHapticsEnabled: () => false,
  hapticSuccess: vi.fn(),
}));
vi.mock("../platform/store-review", () => ({
  noteRunCompleted: vi.fn(),
}));
vi.mock("../preferences/response-streaming", () => ({
  getCachedResponseStreamingEnabled: () => false,
  subscribeResponseStreaming: () => () => undefined,
}));

function snapshot(ids: string[]): MobileSnapshot {
  return {
    botId: "bot-1",
    threadId: "thread-1",
    cursor: ids.length,
    olderCursor: null,
    run: null,
    messages: ids.map((id, index) => ({
      id,
      seq: index + 1,
      role: "bot",
      blocks: [{ kind: "text", text: id }],
    })),
  };
}

function mountSync(initialProps: { botId?: string; messageId?: string; foreground?: boolean }) {
  const probe = {
    history: null as unknown as ThreadHistory,
    errors: [] as Array<string | null>,
    deliverLiveEvent: null as null | ((event: { type: string; seq: number }) => void),
  };

  vi.mocked(subscribeThread).mockImplementation(async (_target, _cursor, onEvent, signal) => {
    probe.deliverLiveEvent = onEvent as unknown as (event: { type: string; seq: number }) => void;
    await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
  });

  function Probe({
    botId = "bot-1",
    messageId,
    foreground = true,
  }: {
    botId?: string;
    messageId?: string;
    foreground?: boolean;
  }) {
    const history = useThreadSnapshot(false);
    const [, setScrollState] = useState<ThreadScrollState>({ detached: false, unread: false });
    const behavior = useRef(new ThreadScrollBehavior());
    const activeBotId = useRef<string | undefined>(botId);
    activeBotId.current = botId;
    const activeGroupId = useRef<string | undefined>(undefined);
    const readVisibleTarget = useRef<string | null>(null);
    const [, setExpandedPeerMarkers] = useState<ReadonlySet<string>>(() => new Set());
    const scroll = { behavior, setState: setScrollState } as unknown as ThreadListScroll;
    useThreadSync({
      history,
      scroll,
      botId,
      messageId,
      readOnly: false,
      foreground,
      focused: true,
      sessionEpoch: 1,
      userId: "user-1",
      activeBotId,
      activeGroupId,
      readVisibleTarget,
      setExpandedPeerMarkers,
      setError: (err) => probe.errors.push(err),
      onRefreshed: vi.fn(),
      refreshMentionBots: async () => undefined,
      markReadIfVisible: vi.fn(),
    });
    probe.history = history;
    return null;
  }

  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (props = initialProps) =>
    act(async () => root.render(createElement(Probe, props)));
  return {
    probe,
    render,
    unmount: () => act(() => root.unmount()),
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("consumes the previous chat's pending save when switching chats", async () => {
  vi.mocked(rpc).mockResolvedValue(snapshot(["first"]) as never);
  const { render, unmount } = mountSync({ botId: "bot-1" });
  try {
    await render();
    vi.mocked(writeSavedThread).mockClear();
    await render({ botId: "bot-2", foreground: false });
    expect(writeSavedThread).toHaveBeenCalledTimes(1);
    notifyConversationCleared("bot-1");
  } finally {
    unmount();
  }
  expect(writeSavedThread).toHaveBeenCalledTimes(1);
});

describe("notification message jump coordination", () => {
  it("fetches once when a notification updates route messageId on a mounted chat, and re-jumps on a repeat tap", async () => {
    const snap = snapshot(["msg-1", "msg-2"]);
    vi.mocked(rpc).mockImplementation(async (method) => {
      if (method === "threads/get") return structuredClone(snap) as never;
      if (method === "threads/messages") {
        return {
          threadId: snap.threadId,
          olderCursor: null,
          messages: structuredClone(snap.messages),
        } as never;
      }
      throw new Error(`unexpected ${method}`);
    });

    const { probe, render, unmount } = mountSync({ botId: "bot-1" });
    try {
      await render({ botId: "bot-1" });
      vi.mocked(rpc).mockClear();

      // Simulate openNotificationThread: event fires synchronously before route params update.
      await act(async () => {
        notifyNotificationThreadOpened({
          pathname: "/thread",
          params: { botId: "bot-1", messageId: "msg-2", spaceId: "space-1" },
        });
      });
      await render({ botId: "bot-1", messageId: "msg-2" });

      const messageCalls = vi
        .mocked(rpc)
        .mock.calls.filter(([method]) => method === "threads/messages");
      expect(messageCalls).toHaveLength(1);
      expect(probe.history.pinnedAroundRef.current?.messageId).toBe("msg-2");
      const firstJumpId = probe.history.pinnedAroundRef.current?.jumpId;

      // Tapping another notification for the same messageId without route params changing still re-jumps.
      await act(async () => {
        notifyNotificationThreadOpened({
          pathname: "/thread",
          params: { botId: "bot-1", messageId: "msg-2", spaceId: "space-1" },
        });
      });
      const repeatMessageCalls = vi
        .mocked(rpc)
        .mock.calls.filter(([method]) => method === "threads/messages");
      expect(repeatMessageCalls).toHaveLength(2);
      expect(probe.history.pinnedAroundRef.current?.jumpId).toBeGreaterThan(firstJumpId ?? 0);
    } finally {
      unmount();
    }
  });

  it("keeps an in-flight notification jump across same-chat foreground resume, but drops it on clear", async () => {
    const snap = snapshot(["msg-1", "msg-2"]);
    const firstAround = deferred<unknown>();
    const secondAround = deferred<unknown>();
    let aroundCalls = 0;
    vi.mocked(rpc).mockImplementation(async (method) => {
      if (method === "threads/get") return structuredClone(snap) as never;
      if (method === "threads/messages") {
        aroundCalls += 1;
        return (aroundCalls === 1 ? firstAround.promise : secondAround.promise) as never;
      }
      throw new Error(`unexpected ${method}`);
    });

    const { probe, render, unmount } = mountSync({ botId: "bot-1", foreground: false });
    try {
      await render({ botId: "bot-1", foreground: false });
      const epochBeforeResume = probe.history.historyEpoch.current;

      // Notification arrives while backgrounded; foreground flips true before RPCs resolve.
      await act(async () => {
        notifyNotificationThreadOpened({
          pathname: "/thread",
          params: { botId: "bot-1", messageId: "msg-2", spaceId: "space-1" },
        });
      });
      await render({ botId: "bot-1", messageId: "msg-2", foreground: true });
      expect(probe.history.historyEpoch.current).toBeGreaterThan(epochBeforeResume);

      await act(async () => {
        firstAround.resolve({
          threadId: snap.threadId,
          olderCursor: null,
          messages: structuredClone(snap.messages),
        });
        await Promise.resolve();
      });
      expect(probe.history.pinnedAroundRef.current?.messageId).toBe("msg-2");

      // A conversation clear invalidates an in-flight jump.
      await act(async () => {
        notifyNotificationThreadOpened({
          pathname: "/thread",
          params: { botId: "bot-1", messageId: "msg-1", spaceId: "space-1" },
        });
      });
      await act(async () => {
        probe.history.clear();
      });
      await act(async () => {
        secondAround.resolve({
          threadId: snap.threadId,
          olderCursor: null,
          messages: structuredClone(snap.messages),
        });
        await Promise.resolve();
      });
      expect(probe.history.pinnedAroundRef.current).toBeNull();
    } finally {
      unmount();
    }
  });

  it("drops an older jump superseded by a thread-only tap and ignores superseded jump errors", async () => {
    const snap = snapshot(["msg-1", "msg-2"]);
    const firstAround = deferred<unknown>();
    const secondAround = deferred<unknown>();
    const thirdAround = deferred<unknown>();
    let aroundCalls = 0;
    vi.mocked(rpc).mockImplementation(async (method) => {
      if (method === "threads/get") return structuredClone(snap) as never;
      if (method === "threads/messages") {
        aroundCalls += 1;
        return [firstAround, secondAround, thirdAround][aroundCalls - 1]!.promise as never;
      }
      throw new Error(`unexpected ${method}`);
    });

    const { probe, render, unmount } = mountSync({ botId: "bot-1" });
    try {
      await render({ botId: "bot-1" });

      // Jump 1 is superseded by a thread-only notification (no messageId).
      await act(async () => {
        notifyNotificationThreadOpened({
          pathname: "/thread",
          params: { botId: "bot-1", messageId: "msg-1", spaceId: "space-1" },
        });
      });
      await act(async () => {
        notifyNotificationThreadOpened({
          pathname: "/thread",
          params: { botId: "bot-1", spaceId: "space-1" },
        });
      });
      await act(async () => {
        firstAround.resolve({
          threadId: snap.threadId,
          olderCursor: null,
          messages: structuredClone(snap.messages),
        });
        await Promise.resolve();
      });
      expect(probe.history.pinnedAroundRef.current).toBeNull();

      // Jump 2 starts, Jump 3 supersedes it and succeeds, then Jump 2 rejects — no error published.
      await act(async () => {
        notifyNotificationThreadOpened({
          pathname: "/thread",
          params: { botId: "bot-1", messageId: "msg-1", spaceId: "space-1" },
        });
      });
      await act(async () => {
        notifyNotificationThreadOpened({
          pathname: "/thread",
          params: { botId: "bot-1", messageId: "msg-2", spaceId: "space-1" },
        });
      });
      await act(async () => {
        thirdAround.resolve({
          threadId: snap.threadId,
          olderCursor: null,
          messages: structuredClone(snap.messages),
        });
        await Promise.resolve();
      });
      expect(probe.history.pinnedAroundRef.current?.messageId).toBe("msg-2");

      await act(async () => {
        secondAround.reject(new Error("stale failure"));
        await Promise.resolve();
      });
      expect(probe.errors).toEqual([]);
      expect(probe.history.pinnedAroundRef.current?.messageId).toBe("msg-2");
    } finally {
      unmount();
    }
  });
});

it.each(["success", "failure"])("keeps newer replies during jump page %s", async (result) => {
  const head = snapshot(["first"]);
  const page = deferred<unknown>();
  vi.mocked(rpc).mockImplementation(
    async (method) =>
      (method === "threads/messages" ? page.promise : structuredClone(head)) as never,
  );
  const { probe, render, unmount } = mountSync({ botId: "bot-1" });
  try {
    await render();
    await render({ botId: "bot-1", messageId: "first" });
    act(() => probe.history.commitSnap(snapshot(["first", "reply"])));
    await act(async () => {
      if (result === "failure") page.reject(new Error("page failed"));
      else page.resolve(head);
    });
    expect(probe.history.snap?.messages.map((message) => message.id)).toEqual(["first", "reply"]);
    expect(probe.history.snapRef.current?.cursor).toBe(2);
  } finally {
    unmount();
  }
});

it("hydrates cached messages on frame 1 when peekSavedThread has a warm snapshot", async () => {
  const saved = snapshot(["cached-1"]);
  const origin = {
    apiBase: "https://app.example.test",
    userId: "user-1",
    spaceId: "space-1",
    sessionGeneration: 1,
    selectionId: "space-1",
    namespace: "ns",
  };
  vi.mocked(peekSavedThread).mockReturnValueOnce({ snapshot: saved, origin });
  let frame1: { snap: MobileSnapshot | null; showingSaved: boolean } | undefined;
  function Frame1Probe() {
    const history = useThreadSnapshot(false, () => peekSavedThread({ botId: "bot-1" }));
    frame1 ??= { snap: history.snap, showingSaved: history.showingSaved };
    return null;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(Frame1Probe)));
    expect(frame1?.showingSaved).toBe(true);
    expect(frame1?.snap?.messages.map((m) => m.id)).toEqual(["cached-1"]);
  } finally {
    act(() => root.unmount());
  }
});
