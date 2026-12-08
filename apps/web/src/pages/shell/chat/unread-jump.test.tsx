// @vitest-environment jsdom
import type { ThreadMessage } from "@rakazo/contracts";
import type { ReadBoundary } from "@rakazo/core";
import { foldPeerReplies } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import type { ComponentProps, RefObject } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rpc } from "../../../lib/query/rpc";
import { Transcript } from "./transcript";
import { UnreadJumpPill } from "./unread-jump-pill";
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
const renderT = (
  messages: readonly ThreadMessage[],
  scrollRef: RefObject<HTMLDivElement | null>,
  extra: Partial<ComponentProps<typeof Transcript>> = {},
) =>
  act(() =>
    root.render(
      <Transcript
        {...({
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
        } as ComponentProps<typeof Transcript>)}
      />,
    ),
  );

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
  it("UnreadJumpPill and useUnreadJump handle showTail, IntersectionObserver, and cross-page failure/landing", async () => {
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
    function Probe(p: {
      showTail?: boolean;
      oc?: number | null;
      divId?: string | null;
      b: ReadBoundary | null;
    }) {
      hook = useUnreadJump({
        scrollRef: { current: scrollEl },
        readBoundary: p.b,
        visibleMessages: p.oc ? [sample[2]!] : sample,
        olderCursor: p.oc ?? null,
        unreadDividerId: p.divId === undefined ? "m2" : p.divId,
        viewingJumpedWindow: false,
        showTail: p.showTail ?? false,
        scrollRequestActive: false,
        meId: "u1",
        onJumpToUnread,
      });
      return null;
    }
    try {
      act(() =>
        root.render(<Probe showTail b={{ visit: 1, seq: 1, firstUnreadMessageId: "m2" }} />),
      );
      expect(hook.pill.visible).toBe(false);
      top = -100;
      act(() => root.render(<Probe b={{ visit: 1, seq: 1, firstUnreadMessageId: "m2" }} />));
      expect(hook.pill.visible).toBe(true);
      top = 120;
      act(() => ioCb!([{ isIntersecting: true } as IntersectionObserverEntry], {} as never));
      expect([hook.pill.visible, disconnect.mock.calls.length > 0]).toEqual([false, true]);

      act(() =>
        root.render(
          <Probe oc={3} divId={null} b={{ visit: 2, seq: 0, firstUnreadMessageId: "m1" }} />,
        ),
      );
      expect(hook.pill).toEqual({ visible: true, mode: "cross-page", targetMessageId: "m1" });
      for (const landed of [false, true]) {
        pending = deferred<boolean>();
        act(() => hook.jump());
        expect(hook.jumping).toBe(true);
        await act(async () => {
          pending.resolve(landed);
          await Promise.resolve();
        });
        expect(hook.pill.visible).toBe(!landed);
      }
    } finally {
      scrollEl.remove();
    }
  });

  it("Transcript gates on cached snapshot & snapToEnd, resolves folded knownFirstUnreadId, and guards viewingHistory", () => {
    const scrollRef: RefObject<HTMLDivElement | null> = { current: null };
    let scrollTop = 0;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.dataset.testid === "transcript")
        return { top: 0, bottom: 400, height: 400 } as DOMRect;
      if (this.dataset.testid === "unread-divider")
        return { top: 100 - scrollTop, bottom: 120 - scrollTop, height: 20 } as DOMRect;
      return { top: 150, bottom: 190, height: 40 } as DOMRect;
    });
    const msgs: ThreadMessage[] = [
      msg("m100", 100, "user", "Self"),
      {
        ...msg("m119", 119, "bot", ""),
        blocks: [{ kind: "child_bot", botId: "c1", name: "H", status: "created" }],
      },
      msg("m120", 120, "bot", "Host"),
    ];
    const [onJumpToUnread, onLoadNewer, onScrollRequestHandled] = [vi.fn(), vi.fn(), vi.fn()];
    const common = {
      olderCursor: 100,
      readBoundary: { visit: 1, seq: 10, firstUnreadMessageId: "m119" },
      onJumpToUnread,
      onLoadNewer,
      onScrollRequestHandled,
    };

    renderT(msgs, scrollRef, { ...common, viewingCachedSnapshot: true });
    const el = container.querySelector<HTMLElement>('[data-testid="transcript"]')!;
    Object.defineProperties(el, {
      clientHeight: { configurable: true, value: 400 },
      scrollHeight: { configurable: true, value: 1_600 },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (v: number) => {
          scrollTop = v;
        },
      },
    });
    vi.mocked(el.scrollTo).mockImplementation(((o: ScrollToOptions) => {
      scrollTop = o.top ?? 0;
    }) as typeof el.scrollTo);
    expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();

    renderT([...msgs, msg("m120b", 120, "bot", "N")], scrollRef, {
      ...common,
      viewingCachedSnapshot: false,
    });
    expect(scrollTop).toBe(1_600);
    const pill = container.querySelector<HTMLButtonElement>('[data-testid="unread-jump-pill"]');
    expect(pill?.textContent).toBe("New messages");
    act(() => pill?.click());
    expect(onJumpToUnread).toHaveBeenCalledWith("in-page", "m120");
    expect(container.querySelector('[data-testid="unread-jump-pill"]')).toBeNull();

    const hostRow = container.querySelector<HTMLElement>('[data-message-id="m120"]')!;
    renderT(msgs, scrollRef, {
      ...common,
      viewingCachedSnapshot: false,
      scrollRequest: { messageId: "m119", nonce: 7 },
    });
    expect(
      [hostRow.scrollIntoView, onScrollRequestHandled].map((f) => vi.mocked(f).mock.calls.length),
    ).toEqual([1, 1]);

    scrollTop = 1_550;
    const onResetNewerLoadFailed = vi.fn(() => true);
    renderT(msgs, scrollRef, {
      ...common,
      viewingCachedSnapshot: false,
      viewingHistory: true,
      onResetNewerLoadFailed,
    });
    act(() => {
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      el.dispatchEvent(new Event("scrollend", { bubbles: true }));
      el.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true }));
    });
    expect([
      onResetNewerLoadFailed.mock.calls.length > 0,
      onLoadNewer.mock.calls.length > 0,
    ]).toEqual([true, true]);
    vi.mocked(el.scrollTo).mockClear();
    renderT([...msgs, msg("m121", 121, "bot", "T")], scrollRef, { viewingHistory: false });
    expect(el.scrollTo).not.toHaveBeenCalled();
  });
});
