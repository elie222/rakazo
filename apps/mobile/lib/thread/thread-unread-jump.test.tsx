// @vitest-environment jsdom
import type { ReadBoundary, ThreadItem } from "@rakazo/core";
import { createThreadView, groupVoiceChats } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { act, createElement, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ListViewToken } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import type { MobileMessage, MobileSnapshot } from "../api/mobile-types";
import { ThreadScrollBehavior } from "./scroll/thread-scroll";
import type { MobileThreadView } from "./thread-history";
import { ThreadJumpAnchor } from "./thread-jump";
import { useUnreadJump } from "./thread-unread-jump";
import { applyThreadMessageJump } from "./thread-window";

vi.mock("../api/api", () => ({ rpc: vi.fn() }));
vi.mock("../api/verified-scope", () => ({ isVerifiedScopeCurrent: () => true }));
vi.mock("../inbox/saved-chats", () => ({ liveSavedChatsScope: async () => ({}) }));

const r = <T,>(current: T) => ({ current });
const msg = (
  id: string,
  seq: number,
  role: "user" | "bot" = "bot",
  extra: Partial<MobileMessage> = {},
): MobileMessage => ({
  id,
  seq,
  role,
  blocks: [{ kind: "text", text: `M${seq}` }],
  ...extra,
});
const tok = (item: ThreadItem<MobileMessage>): ListViewToken => ({
  item,
  key: item.kind === "voiceChat" ? item.key : item.message.id,
  index: 0,
  isViewable: true,
});
const jumpBase = (over: Partial<Parameters<typeof useUnreadJump>[0]>) =>
  ({
    threadKey: "b1",
    userId: "me",
    botId: "b1",
    olderCursor: null,
    showingSaved: false,
    viewingJumpedWindow: false,
    scrollToLiveIndex: vi.fn(),
    applyMessageJump: vi.fn(async () => true),
    ...over,
  }) as Parameters<typeof useUnreadJump>[0];

describe("mobile unread jump", () => {
  let container: HTMLDivElement;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.mocked(rpc).mockReset();
    container = document.createElement("div");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("handles showingSaved, pre-measurement suppression, off-screen SSE, voice groups, and large gaps", () => {
    const scrollToLiveIndex = vi.fn();
    const root = createRoot(container);
    let u!: ReturnType<typeof useUnreadJump>;
    function Probe(p: {
      visit: number;
      b: ReadBoundary | null;
      msgs: MobileMessage[];
      oc?: number | null;
      saved?: boolean;
    }) {
      const [dis, setDis] = useState<number | null>(null);
      u = useUnreadJump(
        jumpBase({
          readBoundary: p.b,
          visit: p.visit,
          visibleMessages: p.msgs,
          liveItems: groupVoiceChats([...p.msgs]).reverse(),
          olderCursor: p.oc ?? null,
          showingSaved: p.saved ?? false,
          dismissed: dis === p.visit,
          onDismiss: useCallback(() => setDis(p.visit), [p.visit]),
          scrollToLiveIndex,
        }),
      );
      return null;
    }
    const render = (p: Parameters<typeof Probe>[0]) =>
      act(() => root.render(createElement(Probe, p)));
    const view = (item: ThreadItem<MobileMessage>) =>
      act(() => u.onViewableItemsChanged({ viewableItems: [tok(item)] }));
    const cached = [
      msg("m1", 1, "user", { author: { id: "me", name: "Me" } }),
      msg("m2", 2, "bot", { callId: "c1" }),
    ];
    const live = [...cached, msg("m3", 3, "bot", { callId: "c1" }), msg("m4", 4), msg("m5", 5)];
    const b1: ReadBoundary = { visit: 1, seq: 1, firstUnreadMessageId: "m2" };
    try {
      render({ visit: 1, b: b1, msgs: cached, saved: true });
      view(groupVoiceChats(cached).reverse()[0]!);
      render({ visit: 1, b: b1, msgs: live, saved: false });
      expect(u.pill.visible).toBe(false);

      const items = groupVoiceChats(live).reverse();
      view(items[0]!);
      expect(u.pill).toEqual({ visible: true, mode: "in-page", targetMessageId: "m2" });
      act(() => u.onPress());
      const [id, idx] = scrollToLiveIndex.mock.calls[0] as [string, () => number];
      expect([id, idx()]).toEqual(["m2", 2]);
      render({ visit: 1, b: b1, msgs: [...live, msg("m6", 6)] });
      expect(u.pill.visible).toBe(false);

      const v2 = [...live, msg("m6", 6)];
      render({ visit: 2, b: { visit: 2, seq: 3 }, msgs: v2 });
      expect(u.pill.targetMessageId).toBe("m4");
      render({ visit: 2, b: { visit: 2, seq: 3 }, msgs: [...v2, msg("m7", 7)] });
      expect(u.pill.visible).toBe(true);
      render({ visit: 3, b: b1, msgs: live });
      view(items.find((i) => i.kind === "voiceChat")!);
      expect(u.pill.visible).toBe(false);

      const gap = [
        msg("m100", 100, "user", { author: { id: "me", name: "Me" } }),
        msg("m120", 120),
        msg("m121", 121),
      ];
      render({
        visit: 4,
        b: { visit: 4, seq: 10, firstUnreadMessageId: "m50" },
        msgs: gap,
        oc: 100,
      });
      expect(u.pill).toEqual({ visible: true, mode: "cross-page", targetMessageId: "m50" });
      render({
        visit: 5,
        b: { visit: 5, seq: 10, firstUnreadMessageId: "m120" },
        msgs: gap,
        oc: 100,
      });
      const gi = groupVoiceChats(gap).reverse();
      view(gi[0]!);
      expect(u.pill).toEqual({ visible: true, mode: "in-page", targetMessageId: "m120" });
      view(gi[1]!);
      expect(u.pill.visible).toBe(false);
    } finally {
      act(() => root.unmount());
    }
  });

  it("keeps cross-page pill on RPC failure, resolves folded target on landing, and preserves live SSE", async () => {
    const live0: MobileSnapshot = {
      threadId: "t1",
      cursor: 20,
      olderCursor: 15,
      run: null,
      messages: [msg("m15", 15), msg("m20", 20)],
    };
    const child = msg("m2", 2, "bot", {
      botId: "b1",
      blocks: [{ kind: "child_bot", botId: "c1", name: "H", status: "created" }],
    });
    const jumped = {
      threadId: "t1",
      olderCursor: 1,
      coveredThroughSeq: 8,
      messages: [msg("m1", 1, "user"), child, msg("m3", 3, "bot", { botId: "b1" })],
    };
    const viewRef = r<MobileThreadView | null>(createThreadView(live0, "live"));
    const jumpScrollTarget = r<string | null>(null);
    let setViewFn!: (v: MobileThreadView | null) => void;
    const commitView = (next: MobileThreadView | null) => {
      viewRef.current = next;
      setViewFn(next);
    };
    const ctx = {
      pinnedScrollTarget: r(null),
      jumpScrollTarget,
      jumpAnchor: r(new ThreadJumpAnchor()),
      joinPinnedAfterLayout: r(null),
      scrollBehavior: r(new ThreadScrollBehavior()),
      viewRef,
      setThreadScrollState: () => {},
      commitView,
      historyEpoch: r(0),
      jumpGeneration: r(0),
      activeBotId: r("b1"),
      activeGroupId: r(undefined),
      newerLoadFailed: r(false),
      pinnedScrollMetrics: r({ offset: 0, viewport: 0, content: 0 }),
      snapshotOrigin: r(null),
      setExpandedPeerMarkers: () => {},
    };
    let u!: ReturnType<typeof useUnreadJump>;
    function Probe() {
      const [view, setView] = useState(viewRef.current);
      const [dis, setDis] = useState(false);
      setViewFn = setView;
      const vis = view?.jumpedWindow?.messages ?? view?.live.messages ?? [];
      u = useUnreadJump(
        jumpBase({
          readBoundary: { visit: 1, seq: 1, firstUnreadMessageId: "m2" },
          visit: 1,
          visibleMessages: vis,
          liveItems: groupVoiceChats([...vis]).reverse(),
          olderCursor: view?.jumpedWindow
            ? view.jumpedWindow.olderCursor
            : (view?.live.olderCursor ?? null),
          viewingJumpedWindow: Boolean(view?.jumpedWindow),
          dismissed: dis,
          onDismiss: () => setDis(true),
          applyMessageJump: (t) => applyThreadMessageJump(ctx, t),
        }),
      );
      return null;
    }
    const root = createRoot(container);
    try {
      act(() => root.render(createElement(Probe)));
      expect(u.pill).toEqual({ visible: true, mode: "cross-page", targetMessageId: "m2" });
      vi.mocked(rpc).mockRejectedValueOnce(new Error("offline"));
      act(() => u.onPress());
      await act(flush);
      expect(u.pill.visible).toBe(true);

      const pending = deferred<typeof jumped>();
      vi.mocked(rpc).mockImplementation(
        async (m) => (m === "threads/get" ? live0 : pending.promise) as never,
      );
      act(() => u.onPress());
      await act(flush);
      act(() =>
        commitView(
          createThreadView(
            { ...live0, cursor: 21, messages: [...live0.messages, msg("m21", 21)] },
            "live",
          ),
        ),
      );
      pending.resolve(jumped);
      await act(flush);
      expect(viewRef.current?.jumpedWindow?.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
      expect(viewRef.current?.live.messages.map((m) => m.id)).toEqual(["m15", "m20", "m21"]);
      expect([jumpScrollTarget.current, u.pill.visible]).toEqual(["m3", false]);
    } finally {
      act(() => root.unmount());
    }
  });
});
