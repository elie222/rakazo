import type { MessageBlock } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  allThreadViewMessages,
  appendJumpedNewerPage,
  applyCachedSnapshot,
  cacheableThreadSnapshot,
  createThreadView,
  leaveJumpedWindow,
  openJumpedWindow,
  prependJumpedOlderPage,
  reconcileThreadViewRefresh,
  resetThreadViewHistory,
  upsertMessageById,
  visibleThreadMessages,
  visibleThreadOlderCursor,
} from "./message-pages.js";

type Message = { id: string; seq?: number; text?: string; blocks?: MessageBlock[] };

const range = (from: number, to: number): Message[] =>
  Array.from({ length: to - from + 1 }, (_, index) => ({
    id: `m${from + index}`,
    seq: from + index,
  }));
const page = (from: number, to: number) => ({
  threadId: "thread",
  messages: range(from, to),
  olderCursor: from > 0 ? from : null,
});
const ids = (messages: readonly Message[]) => messages.map((message) => message.id);
// The latest page plus a reply streaming in.
const latest = () => ({
  ...page(200, 299),
  cursor: 7,
  messages: [...range(200, 299), { id: "progress:run" }],
});

describe("thread views and jumped windows", () => {
  it("opens an older page in a decoupled window while keeping live clean and cacheable", () => {
    const base = createThreadView(latest(), "live");
    const opened = openJumpedWindow(base, page(25, 124));

    expect(opened.live).toBe(base.live);
    expect(opened.live.cursor).toBe(7);
    expect(opened.live.olderCursor).toBe(200);
    expect(opened.expandedHistory).toBe(false);
    expect(opened.jumpedWindow).not.toBeNull();
    expect(opened.jumpedWindow?.newerCursor).toBe(124);
    expect(opened.jumpedWindow?.coveredThroughSeq).toBe(124);
    expect(opened.jumpedWindow?.probeSeq).toBe(125);
    expect(visibleThreadOlderCursor(opened)).toBe(25);
    expect(ids(visibleThreadMessages(opened))).toEqual(ids(range(25, 124)));
    expect(cacheableThreadSnapshot(opened)).toBe(base.live);
  });

  it("bridges a page that reaches the latest messages right away", () => {
    const opened = openJumpedWindow(createThreadView(latest(), "live"), page(150, 249));

    expect(opened.jumpedWindow).toBeNull();
    expect(opened.expandedHistory).toBe(true);
    expect(opened.live.olderCursor).toBe(150);
    expect(ids(visibleThreadMessages(opened))).toEqual([...ids(range(150, 299)), "progress:run"]);
  });

  it("pages forward to the latest messages without gaps, duplicates or early live rows", () => {
    let view = openJumpedWindow(createThreadView(latest(), "live"), page(25, 124));
    // A message created live while reading older history, before any forward page.
    view = {
      ...view,
      live: {
        ...view.live,
        messages: upsertMessageById(view.live.messages, { id: "live" }),
      },
    };
    expect(ids(visibleThreadMessages(view))).not.toContain("live");
    expect(ids(allThreadViewMessages(view))).toContain("live");

    // Pages come back centered on the requested seq, so each overlaps the last one.
    view = appendJumpedNewerPage(view, page(75, 174));
    expect(view.jumpedWindow?.newerCursor).toBe(174);
    expect(view.jumpedWindow?.coveredThroughSeq).toBe(174);
    expect(view.jumpedWindow?.probeSeq).toBe(175);
    expect(ids(visibleThreadMessages(view))).toEqual(ids(range(25, 174)));

    view = appendJumpedNewerPage(view, page(125, 224));
    expect(view.jumpedWindow).toBeNull();
    expect(view.expandedHistory).toBe(true);
    expect(view.live.olderCursor).toBe(25);
    expect(ids(visibleThreadMessages(view))).toEqual([
      ...ids(range(25, 299)),
      "progress:run",
      "live",
    ]);
  });

  it("advances coveredThroughSeq and probeSeq across a hidden-row gap without showing unscanned rows", () => {
    const opened = openJumpedWindow(createThreadView(latest(), "live"), page(25, 124));
    const next = appendJumpedNewerPage(opened, page(74, 124), 174);

    expect(next.jumpedWindow?.newerCursor).toBe(124);
    expect(next.jumpedWindow?.coveredThroughSeq).toBe(174);
    expect(next.jumpedWindow?.probeSeq).toBe(175);
    expect(next.live).toBe(opened.live);
    expect(ids(visibleThreadMessages(next))).toEqual(ids(range(25, 124)));
  });

  it("skips filtered seqs inside a page that still overlaps the covered range", () => {
    const opened = openJumpedWindow(createThreadView(latest(), "live"), page(25, 124));
    const next = appendJumpedNewerPage(opened, {
      threadId: "thread",
      messages: [...range(100, 124), ...range(126, 140)],
      olderCursor: 100,
    });

    expect(next.jumpedWindow?.newerCursor).toBe(140);
    expect(next.jumpedWindow?.coveredThroughSeq).toBe(140);
    expect(next.jumpedWindow?.probeSeq).toBe(141);
    expect(ids(visibleThreadMessages(next))).toEqual([
      ...ids(range(25, 124)),
      ...ids(range(126, 140)),
    ]);
  });

  it("stalls and does not skip a gap to a disjoint page without coverage", () => {
    const opened = openJumpedWindow(createThreadView(latest(), "live"), page(25, 124));
    const next = appendJumpedNewerPage(opened, page(180, 190));

    expect(next).toBe(opened);
    expect(next.jumpedWindow?.newerCursor).toBe(124);
    expect(ids(visibleThreadMessages(next))).toEqual(ids(range(25, 124)));
  });

  it("moves the probe from cursor progress when the next page after a hidden gap omits coverage", () => {
    const opened = openJumpedWindow(createThreadView(latest(), "live"), page(25, 124));
    const first = appendJumpedNewerPage(opened, page(74, 124), 140);
    expect(first.jumpedWindow?.newerCursor).toBe(124);
    expect(first.jumpedWindow?.coveredThroughSeq).toBe(140);
    expect(first.jumpedWindow?.probeSeq).toBe(141);

    const second = appendJumpedNewerPage(first, page(141, 160));
    expect(second.jumpedWindow?.newerCursor).toBe(160);
    expect(second.jumpedWindow?.coveredThroughSeq).toBe(160);
    expect(second.jumpedWindow?.probeSeq).toBe(161);
    expect(ids(visibleThreadMessages(second))).toEqual([
      ...ids(range(25, 124)),
      ...ids(range(141, 160)),
    ]);
  });

  it("bridges once coverage reaches the latest snapshot, hidden rows included", () => {
    const opened = openJumpedWindow(createThreadView(latest(), "live"), page(25, 124));
    const next = appendJumpedNewerPage(opened, page(74, 124), 299);

    expect(next.jumpedWindow).toBeNull();
    expect(next.expandedHistory).toBe(true);
    expect(ids(visibleThreadMessages(next))).toEqual([
      ...ids(range(25, 124)),
      ...ids(range(200, 299)),
      "progress:run",
    ]);
  });

  it("ignores a forward page from another thread", () => {
    const opened = openJumpedWindow(createThreadView(latest(), "live"), page(25, 124));
    const next = appendJumpedNewerPage(opened, {
      ...page(125, 224),
      threadId: "cleared",
    });

    expect(next).toBe(opened);
  });

  it("leaves the window for the latest messages without slicing and pages older history cleanly", () => {
    const opened = openJumpedWindow(createThreadView(latest(), "live"), page(25, 124));
    const left = leaveJumpedWindow(opened);

    expect(left.jumpedWindow).toBeNull();
    expect(left.live).toBe(opened.live);
    expect(ids(visibleThreadMessages(left))).toEqual([...ids(range(200, 299)), "progress:run"]);
    expect(visibleThreadOlderCursor(left)).toBe(200);
    const paged = prependJumpedOlderPage(left, page(100, 199));
    expect(paged.expandedHistory).toBe(true);
    expect(ids(visibleThreadMessages(paged)).slice(0, 101)).toEqual(ids(range(100, 200)));
    expect(leaveJumpedWindow(left)).toBe(left);
  });

  it("never regresses source from live to cached and only caches live views", () => {
    const cached = applyCachedSnapshot(null, { ...page(200, 299), cursor: 5 });
    expect(cached.source).toBe("cached");
    expect(cacheableThreadSnapshot(cached)).toBeNull();

    const live = reconcileThreadViewRefresh(cached, latest(), true);
    expect(live.source).toBe("live");
    expect(cacheableThreadSnapshot(live)).toBe(live.live);

    const lateCache = applyCachedSnapshot(live, { ...page(190, 250), cursor: 3 });
    expect(lateCache).toBe(live);
  });

  it("refuses to drop olderCursor or introduce gaps when opening around empty/all-hidden live tails (CE1/CE2/CE3/CE4)", () => {
    // CE1: empty/just-cleared live with olderCursor: null + newer page with olderCursor != null
    const emptyLive = createThreadView(
      { threadId: "thread", messages: [], olderCursor: null, cursor: 1 },
      "live",
    );
    const ce1 = openJumpedWindow(emptyLive, { ...page(20, 29), olderCursor: 20 }, 29);
    expect(ce1.jumpedWindow).toBeNull();
    expect(ce1.live).toBe(emptyLive.live);

    // CE2: all-hidden live tail (messages: [], olderCursor: 10) + disjoint future page [23..30]
    const hiddenTail = createThreadView(
      { threadId: "thread", messages: [], olderCursor: 10, cursor: 10 },
      "live",
    );
    const ce2 = openJumpedWindow(hiddenTail, { ...page(23, 30), olderCursor: 23 }, 33);
    expect(ce2.jumpedWindow).toBeNull();
    expect(ce2.live).toBe(hiddenTail.live);

    // CE3: empty around page past liveNewest must not clear live.olderCursor
    const liveWithOlder = createThreadView(latest(), "live");
    const ce3 = openJumpedWindow(
      liveWithOlder,
      { threadId: "thread", messages: [], olderCursor: null },
      450,
    );
    expect(ce3.jumpedWindow).toBeNull();
    expect(ce3.live.olderCursor).toBe(200);

    // CE4: contiguous newer page with leading hidden rows (live=[18,19], hidden 20..24, page=[25,26] olderCursor=20)
    const liveBeforeGap = createThreadView(
      { threadId: "thread", messages: range(18, 19), olderCursor: 18, cursor: 19 },
      "live",
    );
    const ce4 = openJumpedWindow(liveBeforeGap, { ...page(25, 26), olderCursor: 20 }, 26);
    expect(ce4.jumpedWindow).toBeNull();
    expect(ids(ce4.live.messages)).toEqual(["m18", "m19", "m25", "m26"]);
    expect(ce4.live.olderCursor).toBe(18);
  });

  it("preserves expandedHistory, jumpedWindow, and skippedImageIds when refreshing from a cached view", () => {
    type PageSnap = {
      threadId: string;
      messages: Message[];
      olderCursor: number | null;
      cursor: number;
      skippedImageIds?: Record<string, readonly string[]>;
    };
    const cachedSnap: PageSnap = {
      threadId: "thread",
      messages: [
        {
          id: "m200",
          seq: 200,
          blocks: [{ kind: "image", artifactId: "a1", mimeType: "image/png", name: "a.png" }],
        },
        ...range(201, 205),
      ],
      olderCursor: 200,
      cursor: 50,
      skippedImageIds: { m200: ["a1"] },
    };
    const cachedExpanded = prependJumpedOlderPage(
      applyCachedSnapshot(null, cachedSnap),
      page(195, 199),
    );
    expect(cachedExpanded.source).toBe("cached");
    expect(cachedExpanded.expandedHistory).toBe(true);

    // Refresh with a lower cursor than the stale cache still promotes to live and retains contiguous history
    const refreshed = reconcileThreadViewRefresh(
      cachedExpanded,
      {
        threadId: "thread",
        messages: [
          {
            id: "m200",
            seq: 200,
            blocks: [
              { kind: "image" as const, artifactId: "a1", mimeType: "image/png", name: "a.png" },
            ],
          },
          ...range(201, 206),
        ],
        olderCursor: 200,
        cursor: 10,
      },
      true,
    );
    expect(refreshed.source).toBe("live");
    expect(refreshed.expandedHistory).toBe(true);
    expect(ids(refreshed.live.messages)).toEqual(ids(range(195, 206)));
    expect(refreshed.live.skippedImageIds).toEqual({ m200: ["a1"] });

    // Cached view with an open jumpedWindow keeps the jumpedWindow across the first live refresh
    const cachedJumped = openJumpedWindow(
      applyCachedSnapshot(null, { ...page(200, 205), cursor: 50 }),
      page(10, 15),
      15,
    );
    const refreshedJumped = reconcileThreadViewRefresh(
      cachedJumped,
      { ...page(200, 206), cursor: 10 },
      true,
    );
    expect(refreshedJumped.source).toBe("live");
    expect(refreshedJumped.jumpedWindow?.messages.map((m) => m.id)).toEqual(ids(range(10, 15)));
  });

  it("drops a pre-clear jumpedWindow when refresh returns olderCursor === null or a disjoint cached tail", () => {
    // Live mode: server cleared thread and received 1 new message (olderCursor === null)
    const liveJumped = openJumpedWindow(
      createThreadView({ ...page(15, 20), cursor: 20 }, "live"),
      page(0, 3),
      3,
    );
    expect(liveJumped.jumpedWindow).not.toBeNull();
    const afterLiveClear = reconcileThreadViewRefresh(
      liveJumped,
      { threadId: "thread", messages: [{ id: "m21", seq: 21 }], olderCursor: null, cursor: 22 },
      true,
    );
    expect(afterLiveClear.jumpedWindow).toBeNull();
    expect(afterLiveClear.expandedHistory).toBe(false);
    expect(ids(afterLiveClear.live.messages)).toEqual(["m21"]);

    // Cached mode: unsubscribed clear + burst > pageSize yields a disjoint recent snapshot
    const cachedJumped = openJumpedWindow(
      applyCachedSnapshot(null, { ...page(15, 20), cursor: 20 }),
      page(0, 3),
      3,
    );
    expect(cachedJumped.jumpedWindow).not.toBeNull();
    const afterCachedBurstClear = reconcileThreadViewRefresh(
      cachedJumped,
      { ...page(30, 35), olderCursor: 30, cursor: 36 },
      true,
    );
    expect(afterCachedBurstClear.source).toBe("live");
    expect(afterCachedBurstClear.jumpedWindow).toBeNull();
    expect(afterCachedBurstClear.expandedHistory).toBe(false);
    expect(ids(afterCachedBurstClear.live.messages)).toEqual(ids(range(30, 35)));
  });

  it("retains SSE-grown history beyond one page on refresh only when preserveLoadedHistory is 'always'", () => {
    const sseGrown = createThreadView({ ...page(10, 25), olderCursor: 10, cursor: 26 }, "live");
    expect(sseGrown.expandedHistory).toBe(false);

    const recent = { ...page(18, 26), olderCursor: 18, cursor: 27 };
    const defaultRefresh = reconcileThreadViewRefresh(sseGrown, recent, true);
    expect(ids(defaultRefresh.live.messages)).toEqual(ids(range(18, 26)));
    expect(defaultRefresh.live.olderCursor).toBe(18);
    expect(defaultRefresh.expandedHistory).toBe(false);

    const alwaysRefresh = reconcileThreadViewRefresh(sseGrown, recent, "always");
    expect(ids(alwaysRefresh.live.messages)).toEqual(ids(range(10, 26)));
    expect(alwaysRefresh.live.olderCursor).toBe(10);
    expect(alwaysRefresh.expandedHistory).toBe(true);

    // Non-contiguous bursts (e.g. post-clear jump past page) still drop old messages even under "always"
    const disjointRefresh = reconcileThreadViewRefresh(
      sseGrown,
      { ...page(40, 48), olderCursor: 40, cursor: 49 },
      "always",
    );
    expect(ids(disjointRefresh.live.messages)).toEqual(ids(range(40, 48)));
    expect(disjointRefresh.live.olderCursor).toBe(40);
    expect(disjointRefresh.expandedHistory).toBe(false);
  });

  it("resets both jumpedWindow and expandedHistory cleanly with resetThreadViewHistory", () => {
    const clean = createThreadView(latest(), "live");
    expect(resetThreadViewHistory(clean)).toBe(clean);

    const expanded = prependJumpedOlderPage(clean, page(150, 199));
    expect(expanded.expandedHistory).toBe(true);
    const resetExpanded = resetThreadViewHistory(expanded);
    expect(resetExpanded.expandedHistory).toBe(false);
    expect(resetExpanded.jumpedWindow).toBeNull();
    expect(resetExpanded.live).toBe(expanded.live);

    const jumpedAndExpanded = openJumpedWindow(expanded, page(10, 20), 20);
    expect(jumpedAndExpanded.jumpedWindow).not.toBeNull();
    expect(jumpedAndExpanded.expandedHistory).toBe(true);
    const resetBoth = resetThreadViewHistory(jumpedAndExpanded);
    expect(resetBoth.expandedHistory).toBe(false);
    expect(resetBoth.jumpedWindow).toBeNull();
    expect(resetBoth.live).toBe(expanded.live);
  });

  it("inherits durable seq when a live bot reply without seq overlaps an opened or bridged page", () => {
    const liveWithUnnumberedReply = createThreadView(
      {
        threadId: "thread",
        olderCursor: 200,
        cursor: 10,
        messages: [
          { id: "m200", seq: 200 },
          { id: "bot-reply", text: "live-updated" },
          { id: "m202", seq: 202 },
        ] as Message[],
      },
      "live",
    );
    const overlappingAround: { threadId: string; olderCursor: number; messages: Message[] } = {
      threadId: "thread",
      olderCursor: 199,
      messages: [
        { id: "m199", seq: 199 },
        { id: "m200", seq: 200 },
        { id: "bot-reply", seq: 201, text: "durable" },
        { id: "m202", seq: 202 },
      ],
    };
    const opened = openJumpedWindow(liveWithUnnumberedReply, overlappingAround, 202);
    expect(opened.jumpedWindow).toBeNull();
    expect(ids(opened.live.messages)).toEqual(["m199", "m200", "bot-reply", "m202"]);
    expect(opened.live.messages.find((m) => m.id === "bot-reply")).toEqual({
      id: "bot-reply",
      seq: 201,
      text: "live-updated",
    });

    // Bridging a jumped window forward into live applies the same seq inheritance.
    const jumped = openJumpedWindow(liveWithUnnumberedReply, page(10, 12), 12);
    expect(jumped.jumpedWindow).not.toBeNull();
    const bridged = appendJumpedNewerPage(jumped, overlappingAround, 202);
    expect(bridged.jumpedWindow).toBeNull();
    expect(ids(bridged.live.messages)).toEqual([
      "m10",
      "m11",
      "m12",
      "m199",
      "m200",
      "bot-reply",
      "m202",
    ]);
    expect(bridged.live.messages.find((m) => m.id === "bot-reply")).toEqual({
      id: "bot-reply",
      seq: 201,
      text: "live-updated",
    });
  });

  it("retains contiguous live history on refresh while a jumpedWindow is open", () => {
    const sseGrown = createThreadView({ ...page(10, 25), olderCursor: 10, cursor: 26 }, "live");
    const jumped = openJumpedWindow(sseGrown, page(1, 3), 3);
    expect(jumped.jumpedWindow).not.toBeNull();

    const recent = { ...page(18, 26), olderCursor: 18, cursor: 27 };
    // Exact ("always") keeps rows 10..17 even when refreshing while viewing a search hit.
    const alwaysRefreshed = reconcileThreadViewRefresh(jumped, recent, "always");
    expect(alwaysRefreshed.jumpedWindow?.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(alwaysRefreshed.expandedHistory).toBe(true);
    const afterLeave = leaveJumpedWindow(alwaysRefreshed);
    expect(ids(afterLeave.live.messages)).toEqual(ids(range(10, 26)));
    expect(afterLeave.live.olderCursor).toBe(10);

    // Default retention (true) drops unexpanded live rows, but retains expandedHistory rows.
    const unexpandedRefreshed = reconcileThreadViewRefresh(jumped, recent, true);
    expect(ids(unexpandedRefreshed.live.messages)).toEqual(ids(range(18, 26)));
    expect(unexpandedRefreshed.expandedHistory).toBe(false);

    const expandedJumped = openJumpedWindow(
      prependJumpedOlderPage(
        createThreadView({ ...page(18, 25), olderCursor: 18, cursor: 26 }, "live"),
        page(10, 17),
      ),
      page(1, 3),
      3,
    );
    const expandedRefreshed = reconcileThreadViewRefresh(expandedJumped, recent, true);
    expect(ids(expandedRefreshed.live.messages)).toEqual(ids(range(10, 26)));
    expect(expandedRefreshed.expandedHistory).toBe(true);
    expect(expandedRefreshed.jumpedWindow?.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);

    // Non-contiguous refresh drops prior live history even under "always".
    const disjointRefreshed = reconcileThreadViewRefresh(
      jumped,
      { ...page(40, 48), olderCursor: 40, cursor: 49 },
      "always",
    );
    expect(ids(disjointRefreshed.live.messages)).toEqual(ids(range(40, 48)));
    expect(disjointRefreshed.expandedHistory).toBe(false);
  });
});
