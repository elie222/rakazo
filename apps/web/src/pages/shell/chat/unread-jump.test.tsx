// @vitest-environment jsdom
import type { Bot, Group, ThreadMessage } from "@rakazo/contracts";
import type { ReadBoundary } from "@rakazo/core";
import { foldPeerReplies } from "@rakazo/core";
import { deferred, flush } from "@rakazo/core/test-async";
import type { ComponentProps, RefObject } from "react";
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import { rpc } from "../../../lib/query/rpc";
import { PointPanelContext } from "../point-ask/point-panel-context";
import { pointPanelParts } from "../point-ask/point-panel-parts";
import { Transcript } from "./transcript";
import { UnreadJumpPill } from "./unread-jump-pill";
import { useChatRead } from "./use-chat-read";
import type { LandedJump } from "./use-message-jump";
import { useUnreadJump } from "./use-unread-jump";

vi.mock("../../../lib/query/rpc", () => ({ rpc: {} }));

let container: HTMLDivElement;
let root: Root;
const noop = () => {};
const msg = (id: string, seq: number, role: "user" | "bot", text: string): ThreadMessage => ({
  id,
  threadId: "t1",
  seq,
  role,
  createdAt: new Date(2026, 0, 1, 10, seq).toISOString(),
  blocks: [{ kind: "text", text }],
});
const noops = Object.fromEntries(
  "onScrollRequestHandled onLoadOlder onOpenBot onAnswer onReply onMarkUnread onQuote onReact onJumpToMessage onOpenPeerMessages onRefresh onBotChanged onAddRoutine onSpeak onOpenComputer onReleaseComputer"
    .split(" ")
    .map((k) => [k, noop]),
);
function transcriptProps(
  messages: readonly ThreadMessage[],
  scrollRef: RefObject<HTMLDivElement | null>,
  extra: Partial<ComponentProps<typeof Transcript>> = {},
): ComponentProps<typeof Transcript> {
  return {
    ...noops,
    scrollRef,
    scrollRequest: null,
    followRequest: 0,
    callHoldsSpeaker: false,
    artifactTarget: { botId: "b1" },
    meId: "u1",
    transcript: foldPeerReplies(messages, { includePeerReceipts: true }),
    showToolActivity: false,
    olderCursor: null,
    unreadAfterSeq: null,
    loadingOlder: false,
    answerableAskIds: new Set(),
    dismissableAskIds: new Set(),
    running: false,
    workingBots: [],
    peerBot: () => ({ name: "Atlas", color: "orange" }),
    voiceReady: false,
    speakingMessageId: null,
    rpc,
    ...extra,
  } as ComponentProps<typeof Transcript>;
}

const renderTranscript = (
  messages: readonly ThreadMessage[],
  scrollRef: RefObject<HTMLDivElement | null>,
  extra: Partial<ComponentProps<typeof Transcript>> = {},
) => act(() => root.render(<Transcript {...transcriptProps(messages, scrollRef, extra)} />));

function mockTranscriptRects(getScrollTop: () => number, dividerOffset = 100) {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.dataset.testid === "transcript")
      return { top: 0, bottom: 400, height: 400 } as DOMRect;
    if (this.dataset.testid === "unread-divider") {
      const top = dividerOffset - getScrollTop();
      return { top, bottom: top + 20, height: 20 } as DOMRect;
    }
    return { top: 150, bottom: 190, height: 40 } as DOMRect;
  });
}

function attachScroller(el: HTMLElement, state: { scrollTop: number; scrollHeight: number }) {
  Object.defineProperties(el, {
    clientHeight: { configurable: true, value: 400 },
    scrollHeight: {
      configurable: true,
      get: () => state.scrollHeight,
    },
    scrollTop: {
      configurable: true,
      get: () => state.scrollTop,
      set: (value: number) => {
        state.scrollTop = value;
      },
    },
  });
  vi.mocked(el.scrollTo).mockImplementation(((options: ScrollToOptions) => {
    state.scrollTop = options.top ?? 0;
  }) as typeof el.scrollTo);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.matchMedia ??= (() => ({
    matches: false,
    addEventListener: noop,
    removeEventListener: noop,
  })) as unknown as typeof window.matchMedia;
  Object.assign(HTMLElement.prototype, {
    scrollTo: vi.fn(),
    scrollIntoView: vi.fn(),
    animate: vi.fn(() => ({}) as Animation),
  });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("web unread jump", () => {
  it("UnreadJumpPill renders accessible copy, invokes onClick, and hides when not visible", () => {
    const onClick = vi.fn();
    act(() =>
      root.render(
        <UnreadJumpPill
          pill={{ visible: true, mode: "in-page", targetMessageId: "m2" }}
          onClick={onClick}
        />,
      ),
    );
    const btn = container.querySelector<HTMLButtonElement>('[data-testid="unread-jump-pill"]');
    expect([btn?.textContent, btn?.getAttribute("aria-label")]).toEqual([
      "New messages",
      "Jump to new messages",
    ]);
    act(() => btn?.click());
    expect(onClick).toHaveBeenCalledTimes(1);

    act(() =>
      root.render(
        <UnreadJumpPill
          pill={{ visible: false, mode: "in-page", targetMessageId: null }}
          onClick={onClick}
        />,
      ),
    );
    expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();
  });

  it("useUnreadJump waits on showTail, dismisses via IntersectionObserver, and retries failed cross-page jumps", async () => {
    let ioCb: IntersectionObserverCallback | null = null;
    const disconnect = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: IntersectionObserverCallback) {
          ioCb = cb;
        }
        observe = vi.fn();
        disconnect = disconnect;
      },
    );
    const sample = [
      msg("m1", 1, "user", "Hi"),
      msg("m2", 2, "bot", "One"),
      msg("m3", 3, "bot", "Two"),
    ];
    const scrollEl = document.body.appendChild(document.createElement("div"));
    Object.defineProperty(scrollEl, "clientHeight", { configurable: true, value: 400 });
    vi.spyOn(scrollEl, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 400,
      height: 400,
    } as DOMRect);
    const divEl = scrollEl.appendChild(document.createElement("div"));
    divEl.setAttribute("data-testid", "unread-divider");
    let top = 100;
    vi.spyOn(divEl, "getBoundingClientRect").mockImplementation(
      () => ({ top, bottom: top + 20, height: 20 }) as DOMRect,
    );
    let pending = deferred<boolean>();
    const onJumpToUnread = vi.fn(() => pending.promise);
    let hook!: ReturnType<typeof useUnreadJump>;

    function Probe(props: {
      showTail?: boolean;
      olderCursor?: number | null;
      unreadDividerId?: string | null;
      boundary: ReadBoundary | null;
    }) {
      hook = useUnreadJump({
        scrollRef: { current: scrollEl },
        readBoundary: props.boundary,
        visibleMessages: props.olderCursor ? [sample[2]!] : sample,
        olderCursor: props.olderCursor ?? null,
        unreadDividerId: props.unreadDividerId === undefined ? "m2" : props.unreadDividerId,
        viewingJumpedWindow: false,
        showTail: props.showTail ?? false,
        scrollRequestActive: false,
        meId: "u1",
        onJumpToUnread,
      });
      return null;
    }

    try {
      act(() =>
        root.render(<Probe showTail boundary={{ visit: 1, seq: 1, firstUnreadMessageId: "m2" }} />),
      );
      expect(hook.pill.visible).toBe(false);

      top = -100;
      act(() => root.render(<Probe boundary={{ visit: 1, seq: 1, firstUnreadMessageId: "m2" }} />));
      expect(hook.pill.visible).toBe(true);

      top = 120;
      act(() => ioCb!([{ isIntersecting: true } as IntersectionObserverEntry], {} as never));
      expect([hook.pill.visible, disconnect.mock.calls.length > 0]).toEqual([false, true]);

      act(() =>
        root.render(
          <Probe
            olderCursor={3}
            unreadDividerId={null}
            boundary={{ visit: 2, seq: 0, firstUnreadMessageId: "m1" }}
          />,
        ),
      );
      expect(hook.pill).toEqual({ visible: true, mode: "cross-page", targetMessageId: "m1" });
      for (const landed of [false, true]) {
        pending = deferred<boolean>();
        act(() => hook.jump());
        expect(hook.jumping).toBe(true);
        await act(async () => {
          pending.resolve(landed);
          await flush();
        });
        expect(hook.jumping).toBe(false);
        expect(hook.pill.visible).toBe(!landed);
      }
    } finally {
      scrollEl.remove();
    }
  });

  it("Transcript gates on cached snapshot, folds child_bot firstUnreadMessageId, and scrolls the unread divider into view", () => {
    const scrollRef: RefObject<HTMLDivElement | null> = { current: null };
    const state = { scrollTop: 0, scrollHeight: 1_600 };
    mockTranscriptRects(() => state.scrollTop);
    const msgs: ThreadMessage[] = [
      msg("m100", 100, "user", "Self"),
      {
        ...msg("m119", 119, "bot", ""),
        blocks: [{ kind: "child_bot", botId: "c1", name: "Helper", status: "created" }],
      },
      msg("m120", 120, "bot", "Host"),
    ];
    const [onJumpToUnread, onScrollRequestHandled] = [vi.fn(), vi.fn()];
    const common = {
      olderCursor: 100,
      readBoundary: { visit: 1, seq: 10, firstUnreadMessageId: "m119" },
      onJumpToUnread,
      onScrollRequestHandled,
    };

    renderTranscript(msgs, scrollRef, { ...common, viewingCachedSnapshot: true });
    const el = container.querySelector<HTMLElement>('[data-testid="transcript"]')!;
    attachScroller(el, state);
    expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();

    renderTranscript([...msgs, msg("m120b", 121, "bot", "Later")], scrollRef, {
      ...common,
      viewingCachedSnapshot: false,
    });
    expect(state.scrollTop).toBe(1_600);
    const pill = container.querySelector<HTMLButtonElement>('[data-testid="unread-jump-pill"]');
    expect(pill?.textContent).toBe("New messages");
    act(() => pill?.click());
    expect(onJumpToUnread).toHaveBeenCalledWith("in-page", "m120");
    expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();

    const scrolled: Element[] = [];
    vi.mocked(HTMLElement.prototype.scrollIntoView).mockImplementation(function (
      this: HTMLElement,
    ) {
      scrolled.push(this);
    });
    renderTranscript(msgs, scrollRef, {
      ...common,
      viewingCachedSnapshot: false,
      scrollRequest: { messageId: "m119", nonce: 7 },
    });
    const divider = container.querySelector<HTMLElement>('[data-testid="unread-divider"]')!;
    expect(scrolled).toEqual([divider]);
    expect(onScrollRequestHandled).toHaveBeenCalledTimes(1);
  });

  it("hides the pill during a deep-link or history jump to another message and restores it on return to latest", () => {
    const scrollRef: RefObject<HTMLDivElement | null> = { current: null };
    const state = { scrollTop: 0, scrollHeight: 1_600 };
    mockTranscriptRects(() => state.scrollTop);
    const jumpedWindow = [msg("m159", 159, "user", "Mid"), msg("m160", 160, "bot", "Target")];
    const latestWindow = [msg("m199", 199, "user", "Near end"), msg("m200", 200, "bot", "Latest")];
    const boundary: ReadBoundary = { visit: 1, seq: 100, firstUnreadMessageId: "m101" };
    const onLoadNewer = vi.fn(async () => {});

    // Pending ?m= jump hides pill before the jumped window lands.
    renderTranscript(latestWindow, scrollRef, {
      olderCursor: 151,
      readBoundary: boundary,
      pendingJump: true,
    });
    expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();

    // Landed on jumped window around m160 (m101 is not in this window): still hidden.
    renderTranscript(jumpedWindow, scrollRef, {
      olderCursor: 140,
      readBoundary: boundary,
      pendingJump: false,
      onLoadNewer,
    });
    expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();

    // Returning to latest drops onLoadNewer and restores the cross-page pill.
    renderTranscript(latestWindow, scrollRef, {
      olderCursor: 151,
      readBoundary: boundary,
      pendingJump: false,
      onLoadNewer: undefined,
    });
    expect(container.querySelector('[data-testid="unread-jump-pill"]')?.textContent).toBe(
      "New messages",
    );
  });

  it("permanently dismisses the pill for the visit when a jumped window shows the unread divider in viewport", () => {
    const scrollRef: RefObject<HTMLDivElement | null> = { current: null };
    const state = { scrollTop: 0, scrollHeight: 1_600 };
    // Divider sits at y = 100 inside the 0..400 viewport when scrollTop = 0.
    mockTranscriptRects(() => state.scrollTop, 100);
    const jumpedAtUnread = [msg("m100", 100, "user", "Before"), msg("m101", 101, "bot", "First")];
    const latestWindow = [msg("m199", 199, "user", "Near end"), msg("m200", 200, "bot", "Latest")];
    const boundary: ReadBoundary = { visit: 1, seq: 100, firstUnreadMessageId: "m101" };
    const onLoadNewer = vi.fn(async () => {});

    // Jumped window lands directly on m101 with its unread divider visible in viewport.
    renderTranscript(jumpedAtUnread, scrollRef, {
      olderCursor: 80,
      readBoundary: boundary,
      onLoadNewer,
    });
    const el = container.querySelector<HTMLElement>('[data-testid="transcript"]')!;
    attachScroller(el, state);
    // Keep scrollTop at 0 (jumped window positioned on the divider) and settle without scrollRequest.
    state.scrollTop = 0;
    renderTranscript([...jumpedAtUnread], scrollRef, {
      olderCursor: 80,
      readBoundary: boundary,
      onLoadNewer,
    });
    expect(container.querySelector('[data-testid="unread-divider"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();

    // Returning to latest keeps the pill dismissed for the rest of this visit.
    renderTranscript(latestWindow, scrollRef, {
      olderCursor: 151,
      readBoundary: boundary,
      onLoadNewer: undefined,
    });
    expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();
  });

  it("suppresses both unread divider and jump pill inside pointPanel", () => {
    const scrollRef: RefObject<HTMLDivElement | null> = { current: null };
    const state = { scrollTop: 1_600, scrollHeight: 1_600 };
    mockTranscriptRects(() => state.scrollTop);
    const msgs = [msg("m1", 1, "user", "Hi"), msg("m2", 2, "bot", "Reply")];
    const pointPanel = {
      ...pointPanelParts,
      icons: new Map<string, string>(),
      since: null,
    };

    act(() =>
      root.render(
        <PointPanelContext value={pointPanel}>
          <Transcript
            {...transcriptProps(msgs, scrollRef, {
              unreadAfterSeq: 1,
              readBoundary: { visit: 1, seq: 1, firstUnreadMessageId: "m2" },
            })}
          />
        </PointPanelContext>,
      ),
    );
    expect(container.querySelector('[data-testid="unread-divider"]')).toBeNull();
    expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();
  });

  it("preserves undefined firstUnreadMessageId so peerReceiptMarksUnread fallback works across a history gap", () => {
    const scrollRef: RefObject<HTMLDivElement | null> = { current: null };
    const state = { scrollTop: 0, scrollHeight: 1_600 };
    mockTranscriptRects(() => state.scrollTop);
    const msgs: ThreadMessage[] = [
      msg("m50", 50, "user", "Earlier in page"),
      {
        ...msg("m51", 51, "bot", ""),
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: "b2",
            fromBotName: "Scout",
            text: "Alert",
            markUnread: true,
          },
        ],
      },
      msg("m52", 52, "bot", "After"),
    ];

    renderTranscript(msgs, scrollRef, {
      olderCursor: 50,
      readBoundary: { visit: 1, seq: 10 },
      viewingCachedSnapshot: true,
    });
    const el = container.querySelector<HTMLElement>('[data-testid="transcript"]')!;
    attachScroller(el, state);
    renderTranscript(msgs, scrollRef, {
      olderCursor: 50,
      readBoundary: { visit: 1, seq: 10 },
      viewingCachedSnapshot: false,
    });
    expect(container.querySelector('[data-testid="unread-divider"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="unread-jump-pill"]')?.textContent).toBe(
      "New messages",
    );
  });

  it("does not let seeing a provisional >10s order-2 divider suppress a late-arriving order-1 boundary (M1)", async () => {
    vi.useFakeTimers();
    const scrollRef: RefObject<HTMLDivElement | null> = { current: null };
    const state = { scrollTop: 0, scrollHeight: 400 };
    // After snapToEnd sets scrollTop = 400, dividerOffset = 500 puts m151 at y = 100 (in viewport).
    mockTranscriptRects(() => state.scrollTop, 500);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    vi.spyOn(document, "hasFocus").mockReturnValue(true);

    type MarkReadResult = {
      unreadAfterSeq: number | null;
      unread: boolean;
      firstUnreadMessageId?: string | null;
    };
    const pendingReads: Array<{ resolve: (value: MarkReadResult) => void }> = [];
    const readRpc = {
      threads: {
        markRead: vi.fn(
          () =>
            new Promise<MarkReadResult>((resolve) => {
              pendingReads.push({ resolve });
            }),
        ),
        markUnread: vi.fn(),
      },
    } as unknown as ReturnType<typeof createSpaceRpc>;
    const bot = { id: "b1", threadId: "t1", unread: true } as Bot;
    const baseMsgs = [msg("m150", 150, "user", "Prior"), msg("m151", 151, "bot", "Provisional")];
    const nextMsgs = [...baseMsgs, msg("m152", 152, "bot", "Later")];

    function Harness({ messages }: { messages: readonly ThreadMessage[] }) {
      const [, setBots] = useState<Bot[]>([bot]);
      const [, setGroups] = useState<Group[]>([]);
      const read = useChatRead({
        rpc: readRpc,
        snapshot: { threadId: "t1", messages: [...messages] },
        active: bot,
        groupId: undefined,
        activeGroup: undefined,
        snoozeNow: 0,
        setBots,
        setGroups,
      });
      return (
        <Transcript
          {...transcriptProps(messages, scrollRef, {
            olderCursor: 150,
            ...read.transcriptProps,
          })}
        />
      );
    }

    const flushMicrotasks = () =>
      act(async () => {
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });

    try {
      act(() => root.render(<Harness messages={baseMsgs} />));
      await flushMicrotasks();
      const el = container.querySelector<HTMLElement>('[data-testid="transcript"]')!;
      attachScroller(el, state);
      expect(pendingReads).toHaveLength(1);

      // A newer message triggers order-2 markRead; after >10s the queue releases it first.
      act(() => root.render(<Harness messages={nextMsgs} />));
      await flushMicrotasks();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await flushMicrotasks();
      expect(pendingReads).toHaveLength(2);

      // Order-2 settles first with provisional divider on m151, which is visible in viewport.
      pendingReads[1]!.resolve({ unreadAfterSeq: 150, unread: false });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="unread-divider"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();

      // Scrolling past m151 keeps m151 dismissed (proving m151 was recorded as viewport-seen).
      state.scrollHeight = 1_600;
      act(() => root.render(<Harness messages={[...nextMsgs, msg("m153", 153, "bot", "End")]} />));
      expect(state.scrollTop).toBe(1_600);
      expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();

      // Order-1 arrives late with the real earlier frontier at m101 (off-page): pill must appear.
      pendingReads[0]!.resolve({
        unreadAfterSeq: 100,
        unread: true,
        firstUnreadMessageId: "m101",
      });
      await flushMicrotasks();
      expect(container.querySelector('[data-testid="unread-jump-pill"]')?.textContent).toBe(
        "New messages",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("remembers confirmed landed jump targets per visit even when returning to latest before markRead resolves (M2)", () => {
    const scrollRef: RefObject<HTMLDivElement | null> = { current: null };
    const state = { scrollTop: 0, scrollHeight: 1_600 };
    mockTranscriptRects(() => state.scrollTop);
    const jumpedAtUnread = [msg("m100", 100, "user", "Before"), msg("m101", 101, "bot", "First")];
    const latestWindow = [msg("m199", 199, "user", "Near end"), msg("m200", 200, "bot", "Latest")];
    const onLoadNewer = vi.fn(async () => {});
    const landedAt101: LandedJump = { ids: ["m101"], nonce: 1 };

    // Visit 1: deep-link lands on m101 while markRead is still in flight (readBoundary === null).
    renderTranscript(jumpedAtUnread, scrollRef, {
      olderCursor: 80,
      readVisit: 1,
      readBoundary: null,
      landedJump: landedAt101,
      onLoadNewer,
    });
    const el = container.querySelector<HTMLElement>('[data-testid="transcript"]')!;
    attachScroller(el, state);

    // User clicks "Jump to latest" before markRead resolves.
    renderTranscript(latestWindow, scrollRef, {
      olderCursor: 151,
      readVisit: 1,
      readBoundary: null,
      landedJump: landedAt101,
      onLoadNewer: undefined,
    });
    expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();

    // markRead resolves targeting m101: stays dismissed because visit 1 already landed on m101.
    renderTranscript(latestWindow, scrollRef, {
      olderCursor: 151,
      readVisit: 1,
      readBoundary: { visit: 1, seq: 100, order: 1, firstUnreadMessageId: "m101" },
      landedJump: landedAt101,
      onLoadNewer: undefined,
    });
    expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();

    // A boundary targeting a different message (m90) is NOT suppressed by landing on m101.
    renderTranscript(latestWindow, scrollRef, {
      olderCursor: 151,
      readVisit: 1,
      readBoundary: { visit: 1, seq: 89, order: 1, firstUnreadMessageId: "m90" },
      landedJump: landedAt101,
      onLoadNewer: undefined,
    });
    expect(container.querySelector('[data-testid="unread-jump-pill"]')?.textContent).toBe(
      "New messages",
    );

    // Next visit (visit 2) resets landed targets, so the stale nonce does not suppress m101.
    renderTranscript(latestWindow, scrollRef, {
      olderCursor: 151,
      readVisit: 2,
      readBoundary: { visit: 2, seq: 100, order: 1, firstUnreadMessageId: "m101" },
      landedJump: landedAt101,
      onLoadNewer: undefined,
    });
    expect(container.querySelector('[data-testid="unread-jump-pill"]')?.textContent).toBe(
      "New messages",
    );
  });

  it("only dismisses in-page unread jumps when onJumpToUnread confirms success (M4)", async () => {
    const sample = [
      msg("m1", 1, "user", "Hi"),
      msg("m2", 2, "bot", "One"),
      msg("m3", 3, "bot", "Two"),
    ];
    const scrollEl = document.body.appendChild(document.createElement("div"));
    Object.defineProperty(scrollEl, "clientHeight", { configurable: true, value: 400 });
    vi.spyOn(scrollEl, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 400,
      height: 400,
    } as DOMRect);
    const divEl = scrollEl.appendChild(document.createElement("div"));
    divEl.setAttribute("data-testid", "unread-divider");
    vi.spyOn(divEl, "getBoundingClientRect").mockReturnValue({
      top: -120,
      bottom: -100,
      height: 20,
    } as DOMRect);

    let nextResult: boolean | Promise<boolean> = false;
    const onJumpToUnread = vi.fn(() => nextResult);
    let hook!: ReturnType<typeof useUnreadJump>;

    function Probe() {
      hook = useUnreadJump({
        scrollRef: { current: scrollEl },
        readBoundary: { visit: 1, seq: 1, firstUnreadMessageId: "m2" },
        visibleMessages: sample,
        olderCursor: null,
        unreadDividerId: "m2",
        viewingJumpedWindow: false,
        showTail: false,
        scrollRequestActive: false,
        meId: "u1",
        onJumpToUnread,
      });
      return null;
    }

    try {
      act(() => root.render(<Probe />));
      expect(hook.pill).toEqual({ visible: true, mode: "in-page", targetMessageId: "m2" });

      // Sync false leaves pill visible and retryable.
      act(() => hook.jump());
      expect(hook.pill.visible).toBe(true);

      // Async false leaves pill visible and retryable.
      let pending = deferred<boolean>();
      nextResult = pending.promise;
      act(() => hook.jump());
      expect(hook.jumping).toBe(true);
      await act(async () => {
        pending.resolve(false);
        await flush();
      });
      expect(hook.jumping).toBe(false);
      expect(hook.pill.visible).toBe(true);

      // Async true confirms landing and dismisses the pill.
      pending = deferred<boolean>();
      nextResult = pending.promise;
      act(() => hook.jump());
      await act(async () => {
        pending.resolve(true);
        await flush();
      });
      expect(hook.jumping).toBe(false);
      expect(hook.pill.visible).toBe(false);
    } finally {
      scrollEl.remove();
    }
  });
});
