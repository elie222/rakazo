// @vitest-environment jsdom
import type { ReadBoundary, ThreadItem } from "@rakazo/core";
import { groupVoiceChats, leaveThreadWindow, threadWindowMessages } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import { act, createElement, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ListViewToken } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import type { MobileMessage, MobileSnapshot } from "../api/mobile-types";
import { ThreadScrollBehavior } from "./scroll/thread-scroll";
import { ThreadJumpAnchor } from "./thread-jump";
import { useUnreadJump } from "./thread-unread-jump";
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
    highlightedMessageId: null,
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

  it("handles showingSaved, pre-measurement suppression, off-screen SSE, voice groups, large gaps, and undefined fallback", () => {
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

      // Omitted firstUnreadMessageId (undefined, never coerced to null) keeps #8441 peer-receipt fallback.
      const receiptGap = [
        msg("m100", 100, "user", {
          blocks: [
            {
              kind: "bot_message_received",
              fromBotId: "peer",
              fromBotName: "Peer",
              text: "Ping",
              markUnread: true,
            },
          ],
        }),
        msg("m101", 101),
      ];
      render({
        visit: 6,
        b: { visit: 6, seq: 10 },
        msgs: receiptGap,
        oc: 100,
      });
      const ri = groupVoiceChats(receiptGap).reverse();
      view(ri[0]!);
      expect(u.pill).toEqual({ visible: true, mode: "in-page", targetMessageId: "m100" });
    } finally {
      act(() => root.unmount());
    }
  });

  it.each([
    { target: "m50", late: false, dismiss: true },
    { target: "m160", late: false, dismiss: false },
    { target: "m50", late: true, dismiss: true },
    { target: "m160", late: true, dismiss: false },
  ])(
    "dismisses only a deep-link to the divider (target=$target, late markRead=$late)",
    ({ target, late, dismiss }) => {
      const root = createRoot(container);
      const tail = [msg("m150", 150), msg("m160", 160), msg("m200", 200)];
      const pinnedPage = [msg("m49", 49, "user"), msg("m50", 50), msg("m160", 160)];
      const boundary: ReadBoundary = { visit: 1, seq: 49, firstUnreadMessageId: "m50" };
      const onDismiss = vi.fn();
      let jump!: ReturnType<typeof useUnreadJump>;
      function Probe({
        readBoundary,
        pinned,
        highlighted,
      }: {
        readBoundary: ReadBoundary | null;
        pinned: boolean;
        highlighted: boolean;
      }) {
        const [dismissed, setDismissed] = useState(false);
        const messages = pinned ? pinnedPage : tail;
        jump = useUnreadJump(
          jumpBase({
            readBoundary,
            visit: boundary.visit,
            visibleMessages: messages,
            liveItems: groupVoiceChats(messages).reverse(),
            olderCursor: pinned ? 49 : 150,
            viewingJumpedWindow: pinned,
            highlightedMessageId: highlighted ? target : null,
            pinnedTargetMessageId: pinned ? target : null,
            dismissed,
            onDismiss: useCallback(() => {
              onDismiss();
              setDismissed(true);
            }, []),
          }),
        );
        return null;
      }
      const render = (props: Parameters<typeof Probe>[0]) =>
        act(() => root.render(createElement(Probe, props)));
      try {
        render({ readBoundary: late ? null : boundary, pinned: true, highlighted: true });
        expect(jump.pill.visible).toBe(false);
        if (late) {
          // The 1,200 ms highlight has expired but markRead's 2,000 ms lookup is still pending.
          render({ readBoundary: null, pinned: true, highlighted: false });
          expect(onDismiss).not.toHaveBeenCalled();
        }
        render({ readBoundary: boundary, pinned: true, highlighted: false });
        expect(jump.pill.visible).toBe(false);
        expect(onDismiss).not.toHaveBeenCalled();

        render({ readBoundary: boundary, pinned: false, highlighted: false });
        if (dismiss) {
          expect(jump.pill.visible).toBe(false);
        } else {
          expect(jump.pill).toEqual({ visible: true, mode: "cross-page", targetMessageId: "m50" });
        }
      } finally {
        act(() => root.unmount());
      }
    },
  );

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
    const snapRef = r<MobileSnapshot | null>(live0);
    const pinnedAroundRef = r<PinnedThreadWindow | null>(null);
    const jumpScrollTarget = r<string | null>(null);
    let setSnapFn!: (next: MobileSnapshot | null) => void;
    const commitSnap = (next: MobileSnapshot | null) => {
      snapRef.current = next;
      setSnapFn(next);
    };
    const ctx = {
      pinnedAroundRef,
      jumpScrollTarget,
      jumpAnchor: r(new ThreadJumpAnchor()),
      joinPinnedAfterLayout: r<number | null>(null),
      expandedHistoryThread: r<string | null>(null),
      scrollBehavior: r(new ThreadScrollBehavior()),
      snapRef,
      setThreadScrollState: () => {},
      commitSnap,
      jumpGeneration: r(0),
      activeBotId: r<string | undefined>("b1"),
      activeGroupId: r<string | undefined>(undefined),
      newerLoadFailed: r(false),
      pinnedScrollMetrics: r({ offset: 0, viewport: 0, content: 0 }),
      snapshotOrigin: r(null),
      setExpandedPeerMarkers: () => {},
      setShowingSaved: () => {},
    };
    let u!: ReturnType<typeof useUnreadJump>;
    function Probe() {
      const [snap, setSnap] = useState(snapRef.current);
      const [dis, setDis] = useState(false);
      setSnapFn = setSnap;
      const pinned = pinnedAroundRef.current;
      const vis = snap ? [...threadWindowMessages(snap.messages, pinned?.newerCursor ?? null)] : [];
      u = useUnreadJump(
        jumpBase({
          readBoundary: { visit: 1, seq: 1, firstUnreadMessageId: "m2" },
          visit: 1,
          visibleMessages: vis,
          liveItems: groupVoiceChats(vis).reverse(),
          olderCursor: snap?.olderCursor ?? null,
          viewingJumpedWindow: Boolean(pinned || jumpScrollTarget.current),
          dismissed: dis,
          onDismiss: () => setDis(true),
          applyMessageJump: (t) => applyThreadMessageJump(ctx, t, new AbortController().signal),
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
        commitSnap({
          ...live0,
          cursor: 21,
          messages: [...live0.messages, msg("m21", 21)],
        }),
      );
      pending.resolve(jumped);
      await act(flush);
      const pinnedWindow = threadWindowMessages(
        snapRef.current!.messages,
        pinnedAroundRef.current!.newerCursor,
      );
      const liveAfterLeave = leaveThreadWindow(
        snapRef.current!,
        pinnedAroundRef.current!.newerCursor,
      );
      expect(pinnedWindow.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
      expect(liveAfterLeave.messages.map((m) => m.id)).toEqual(["m15", "m20", "m21"]);
      expect([jumpScrollTarget.current, u.pill.visible]).toEqual(["m3", false]);
    } finally {
      act(() => root.unmount());
    }
  });

  it("keeps viewport-seen divider dismissal per message so late order-1 boundary is never suppressed (M1)", () => {
    const root = createRoot(container);
    const onDismiss = vi.fn();
    const tail = [msg("m150", 150, "user"), msg("m151", 151), msg("m152", 152)];
    const tailItems = groupVoiceChats(tail).reverse();
    let jump!: ReturnType<typeof useUnreadJump>;
    function Probe({
      readBoundary,
      dismissed = false,
    }: {
      readBoundary: ReadBoundary | null;
      dismissed?: boolean;
    }) {
      jump = useUnreadJump(
        jumpBase({
          readBoundary,
          visit: 1,
          visibleMessages: tail,
          liveItems: tailItems,
          olderCursor: 150,
          dismissed,
          onDismiss,
        }),
      );
      return null;
    }
    const render = (props: Parameters<typeof Probe>[0]) =>
      act(() => root.render(createElement(Probe, props)));
    try {
      // Provisional order-2 boundary lands first with divider at m151; user sees m151 on screen.
      render({ readBoundary: { visit: 1, seq: 150, order: 2 } });
      const m151Item = tailItems.find(
        (item) => item.kind === "message" && item.message.id === "m151",
      )!;
      act(() => jump.onViewableItemsChanged({ viewableItems: [tok(m151Item)] }));
      expect(jump.pill.visible).toBe(false);
      expect(onDismiss).not.toHaveBeenCalled();

      // Late order-1 boundary arrives targeting off-page m101: must NOT be suppressed by seeing m151.
      render({
        readBoundary: { visit: 1, seq: 100, firstUnreadMessageId: "m101", order: 1 },
      });
      expect(jump.pill).toEqual({ visible: true, mode: "cross-page", targetMessageId: "m101" });

      // Explicit visit-wide dismissal (send/clear) still hides any boundary for the visit.
      render({
        readBoundary: { visit: 1, seq: 100, firstUnreadMessageId: "m101", order: 1 },
        dismissed: true,
      });
      expect(jump.pill.visible).toBe(false);
    } finally {
      act(() => root.unmount());
    }
  });

  it("remembers confirmed landed jump targets per visit when returning to latest before markRead resolves (M2)", () => {
    const root = createRoot(container);
    const tail = [msg("m150", 150), msg("m160", 160), msg("m200", 200)];
    const pinnedPage = [msg("m100", 100, "user"), msg("m101", 101), msg("m102", 102)];
    let jump!: ReturnType<typeof useUnreadJump>;
    function Probe({
      visit,
      readBoundary,
      pinned,
      pinnedTarget,
      messages,
    }: {
      visit: number;
      readBoundary: ReadBoundary | null;
      pinned: boolean;
      pinnedTarget: string | null;
      messages: MobileMessage[];
    }) {
      jump = useUnreadJump(
        jumpBase({
          readBoundary,
          visit,
          visibleMessages: messages,
          liveItems: groupVoiceChats(messages).reverse(),
          olderCursor: pinned ? 100 : 150,
          viewingJumpedWindow: pinned,
          pinnedTargetMessageId: pinnedTarget,
          dismissed: false,
          onDismiss: vi.fn(),
        }),
      );
      return null;
    }
    const render = (props: Parameters<typeof Probe>[0]) =>
      act(() => root.render(createElement(Probe, props)));
    try {
      // Unconfirmed target not present in visibleMessages must not be recorded.
      render({
        visit: 1,
        readBoundary: null,
        pinned: true,
        pinnedTarget: "m101",
        messages: tail,
      });
      render({
        visit: 1,
        readBoundary: { visit: 1, seq: 100, firstUnreadMessageId: "m101" },
        pinned: false,
        pinnedTarget: null,
        messages: tail,
      });
      expect(jump.pill).toEqual({ visible: true, mode: "cross-page", targetMessageId: "m101" });

      // Visit 2: deep-link #101 lands in pinnedPage, user taps "Jump to latest" BEFORE markRead resolves.
      render({
        visit: 2,
        readBoundary: null,
        pinned: true,
        pinnedTarget: "m101",
        messages: pinnedPage,
      });
      render({
        visit: 2,
        readBoundary: null,
        pinned: false,
        pinnedTarget: null,
        messages: tail,
      });
      render({
        visit: 2,
        readBoundary: { visit: 2, seq: 100, firstUnreadMessageId: "m101" },
        pinned: false,
        pinnedTarget: null,
        messages: tail,
      });
      expect(jump.pill.visible).toBe(false);

      // Visit 3 resets landed targets, so the same boundary shows the pill again.
      render({
        visit: 3,
        readBoundary: { visit: 3, seq: 100, firstUnreadMessageId: "m101" },
        pinned: false,
        pinnedTarget: null,
        messages: tail,
      });
      expect(jump.pill).toEqual({ visible: true, mode: "cross-page", targetMessageId: "m101" });
    } finally {
      act(() => root.unmount());
    }
  });

  it("dismisses divider scrolled into view inside a jumped window without marking live viewport ready (M3)", () => {
    const root = createRoot(container);
    const tail = [msg("m150", 150), msg("m160", 160), msg("m200", 200)];
    const jumped = [msg("m100", 100, "user"), msg("m101", 101), msg("m160", 160)];
    const jumpedItems = groupVoiceChats(jumped).reverse();
    const tailItems = groupVoiceChats(tail).reverse();
    let jump!: ReturnType<typeof useUnreadJump>;
    function Probe({
      visit,
      readBoundary,
      viewingJumpedWindow,
      messages,
      items,
      pinnedTarget = null,
    }: {
      visit: number;
      readBoundary: ReadBoundary | null;
      viewingJumpedWindow: boolean;
      messages: MobileMessage[];
      items: ThreadItem<MobileMessage>[];
      pinnedTarget?: string | null;
    }) {
      jump = useUnreadJump(
        jumpBase({
          readBoundary,
          visit,
          visibleMessages: messages,
          liveItems: items,
          olderCursor: viewingJumpedWindow ? 100 : 150,
          viewingJumpedWindow,
          pinnedTargetMessageId: pinnedTarget,
          dismissed: false,
          onDismiss: vi.fn(),
        }),
      );
      return null;
    }
    const render = (props: Parameters<typeof Probe>[0]) =>
      act(() => root.render(createElement(Probe, props)));
    try {
      const boundary: ReadBoundary = { visit: 1, seq: 100, firstUnreadMessageId: "m101" };
      // Jump to #160 (not the divider #101).
      render({
        visit: 1,
        readBoundary: boundary,
        viewingJumpedWindow: true,
        messages: jumped,
        items: jumpedItems,
        pinnedTarget: "m160",
      });
      // Stale callback from another dataset is ignored.
      const staleItem = groupVoiceChats([msg("stale", 1)])[0]!;
      act(() => jump.onViewableItemsChanged({ viewableItems: [tok(staleItem)] }));

      // Scroll inside the jumped window until divider #101 becomes viewable.
      const dividerItem = jumpedItems.find(
        (item) => item.kind === "message" && item.message.id === "m101",
      )!;
      act(() => jump.onViewableItemsChanged({ viewableItems: [tok(dividerItem)] }));

      // Tap "Jump to latest": pill for #101 must stay dismissed.
      render({
        visit: 1,
        readBoundary: boundary,
        viewingJumpedWindow: false,
        messages: tail,
        items: tailItems,
      });
      expect(jump.pill.visible).toBe(false);

      // In a new visit where the jumped window only views #160 (not divider #160), leaving to
      // live tail keeps viewportReady false until the live list reports viewability.
      const v2Boundary: ReadBoundary = { visit: 2, seq: 150, firstUnreadMessageId: "m160" };
      render({
        visit: 2,
        readBoundary: v2Boundary,
        viewingJumpedWindow: true,
        messages: jumped,
        items: jumpedItems,
        pinnedTarget: "m100",
      });
      act(() => jump.onViewableItemsChanged({ viewableItems: [tok(jumpedItems[2]!)] }));
      render({
        visit: 2,
        readBoundary: v2Boundary,
        viewingJumpedWindow: false,
        messages: tail,
        items: tailItems,
      });
      expect(jump.pill.visible).toBe(false);
      act(() => jump.onViewableItemsChanged({ viewableItems: [tok(tailItems[0]!)] }));
      expect(jump.pill).toEqual({ visible: true, mode: "in-page", targetMessageId: "m160" });
    } finally {
      act(() => root.unmount());
    }
  });

  it("does not dismiss on in-page missing index or unlanded cross-page jump (M4)", async () => {
    const root = createRoot(container);
    const scrollToLiveIndex = vi.fn();
    const applyMessageJump = vi.fn<() => Promise<boolean>>();
    const onDismiss = vi.fn();
    const msgs = [msg("m1", 1, "user"), msg("m2", 2), msg("m3", 3)];
    const fullItems = groupVoiceChats(msgs).reverse();
    const missingTargetItems = groupVoiceChats([msg("m1", 1, "user"), msg("m3", 3)]).reverse();
    let jump!: ReturnType<typeof useUnreadJump>;
    function Probe({
      visit,
      readBoundary,
      items,
      olderCursor = null,
    }: {
      visit: number;
      readBoundary: ReadBoundary | null;
      items: ThreadItem<MobileMessage>[];
      olderCursor?: number | null;
    }) {
      const [dismissed, setDismissed] = useState<number | null>(null);
      jump = useUnreadJump(
        jumpBase({
          readBoundary,
          visit,
          visibleMessages: msgs,
          liveItems: items,
          olderCursor,
          dismissed: dismissed === visit,
          onDismiss: useCallback(() => {
            onDismiss();
            setDismissed(visit);
          }, [visit]),
          scrollToLiveIndex,
          applyMessageJump,
        }),
      );
      return null;
    }
    const render = (props: Parameters<typeof Probe>[0]) =>
      act(() => root.render(createElement(Probe, props)));
    try {
      // In-page jump when target index resolves to -1 must neither dismiss nor scroll.
      render({
        visit: 1,
        readBoundary: { visit: 1, seq: 1, firstUnreadMessageId: "m2" },
        items: missingTargetItems,
      });
      act(() => jump.onViewableItemsChanged({ viewableItems: [tok(missingTargetItems[0]!)] }));
      expect(jump.pill).toEqual({ visible: true, mode: "in-page", targetMessageId: "m2" });
      act(() => jump.onPress());
      expect(onDismiss).not.toHaveBeenCalled();
      expect(scrollToLiveIndex).not.toHaveBeenCalled();
      expect(jump.pill.visible).toBe(true);

      // Once present in liveItems, in-page jump dismisses and scrolls.
      render({
        visit: 1,
        readBoundary: { visit: 1, seq: 1, firstUnreadMessageId: "m2" },
        items: fullItems,
      });
      act(() => jump.onPress());
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(scrollToLiveIndex).toHaveBeenCalledTimes(1);
      expect(jump.pill.visible).toBe(false);

      // Cross-page jump returning false keeps pill visible and allows retry until true.
      onDismiss.mockReset();
      render({
        visit: 2,
        readBoundary: { visit: 2, seq: 1, firstUnreadMessageId: "m0" },
        items: fullItems,
        olderCursor: 10,
      });
      expect(jump.pill).toEqual({ visible: true, mode: "cross-page", targetMessageId: "m0" });
      applyMessageJump.mockResolvedValueOnce(false);
      act(() => jump.onPress());
      await act(flush);
      expect(onDismiss).not.toHaveBeenCalled();
      expect(jump.pill.visible).toBe(true);

      applyMessageJump.mockResolvedValueOnce(true);
      act(() => jump.onPress());
      await act(flush);
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(jump.pill.visible).toBe(false);
    } finally {
      act(() => root.unmount());
    }
  });

  it("tracks pinned ScrollView divider visibility via row layout + viewport scroll and preserves folded child_bot raw id parity", () => {
    const root = createRoot(container);
    const tail = [msg("m150", 150), msg("m160", 160), msg("m200", 200)];
    const jumped = [msg("m100", 100, "user"), msg("m101", 101), msg("m160", 160)];
    const foldedJumped = [msg("m100", 100, "user"), msg("m102", 102), msg("m160", 160)];
    let jump!: ReturnType<typeof useUnreadJump>;
    function Probe({
      visit,
      readBoundary,
      rawFirstUnreadMessageId,
      viewingJumpedWindow,
      messages,
      pinnedTarget = null,
    }: {
      visit: number;
      readBoundary: ReadBoundary | null;
      rawFirstUnreadMessageId?: string | null;
      viewingJumpedWindow: boolean;
      messages: MobileMessage[];
      pinnedTarget?: string | null;
    }) {
      jump = useUnreadJump(
        jumpBase({
          readBoundary,
          rawFirstUnreadMessageId,
          visit,
          visibleMessages: messages,
          liveItems: groupVoiceChats(messages).reverse(),
          olderCursor: viewingJumpedWindow ? 100 : 150,
          viewingJumpedWindow,
          pinnedTargetMessageId: pinnedTarget,
          dismissed: false,
          onDismiss: vi.fn(),
        }),
      );
      return null;
    }
    const render = (props: Parameters<typeof Probe>[0]) =>
      act(() => root.render(createElement(Probe, props)));
    try {
      // (a) Divider outside pinned viewport does NOT dismiss on return to latest.
      const v1Boundary: ReadBoundary = { visit: 1, seq: 100, firstUnreadMessageId: "m101" };
      render({
        visit: 1,
        readBoundary: v1Boundary,
        viewingJumpedWindow: true,
        messages: jumped,
        pinnedTarget: "m160",
      });
      act(() => {
        jump.onPinnedRowLayout("m101", 100, 60);
        jump.onPinnedDividerLayout("m101", 100, 20);
        jump.onPinnedRowLayout("m160", 900, 60);
        jump.onPinnedViewportChange(700, 400);
      });
      render({
        visit: 1,
        readBoundary: v1Boundary,
        viewingJumpedWindow: false,
        messages: tail,
      });
      expect(jump.pill).toEqual({ visible: true, mode: "cross-page", targetMessageId: "m101" });

      // (b) Scrolling pinned ScrollView back over divider #101 keeps pill dismissed on return to latest.
      const v2Boundary: ReadBoundary = { visit: 2, seq: 100, firstUnreadMessageId: "m101" };
      render({
        visit: 2,
        readBoundary: v2Boundary,
        viewingJumpedWindow: true,
        messages: jumped,
        pinnedTarget: "m160",
      });
      act(() => {
        jump.onPinnedRowLayout("m101", 100, 60);
        jump.onPinnedDividerLayout("m101", 100, 20);
        jump.onPinnedViewportChange(700, 400);
        jump.onPinnedViewportChange(80, 400);
      });
      render({
        visit: 2,
        readBoundary: v2Boundary,
        viewingJumpedWindow: false,
        messages: tail,
      });
      expect(jump.pill.visible).toBe(false);

      // (c) Folded child_bot announcement raw id ("m101" -> host "m102"): viewing host inside
      // pinned window also suppresses the raw id once returning to latest evicts fold maps.
      render({
        visit: 3,
        readBoundary: { visit: 3, seq: 100, firstUnreadMessageId: "m102" },
        rawFirstUnreadMessageId: "m101",
        viewingJumpedWindow: true,
        messages: foldedJumped,
        pinnedTarget: "m160",
      });
      act(() => {
        jump.onPinnedRowLayout("m102", 120, 60);
        jump.onPinnedDividerLayout("m102", 120, 20);
        jump.onPinnedViewportChange(100, 400);
      });
      render({
        visit: 3,
        readBoundary: { visit: 3, seq: 100, firstUnreadMessageId: "m101" },
        rawFirstUnreadMessageId: "m101",
        viewingJumpedWindow: false,
        messages: tail,
      });
      expect(jump.pill.visible).toBe(false);
    } finally {
      act(() => root.unmount());
    }
  });
});
