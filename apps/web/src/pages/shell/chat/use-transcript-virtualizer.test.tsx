// @vitest-environment jsdom
import type { ThreadMessage } from "@rakazo/contracts";
import { foldPeerReplies } from "@rakazo/core";
import type { ComponentProps, RefObject } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { firstVisibleTranscriptRow, transcriptRowTop } from "../../../lib/chat/transcript-scroll";
import { rpc } from "../../../lib/query/rpc";
import { ChatFindOpenContext } from "./chat-column";
import { Transcript } from "./transcript";

vi.mock("../../../lib/query/rpc", () => ({ rpc: {} }));

let container: HTMLDivElement;
let root: Root;
let scrollRef: RefObject<HTMLDivElement | null>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { ...globalThis.CSS, escape: (id: string) => id });
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  HTMLElement.prototype.animate = vi.fn();
  HTMLElement.prototype.scrollTo = vi.fn(function (
    this: HTMLElement,
    options?: ScrollToOptions | number,
  ) {
    const top = typeof options === "number" ? options : (options?.top ?? 0);
    if (this.scrollTop !== top) {
      this.scrollTop = top;
      this.dispatchEvent(new Event("scroll"));
    }
  }) as unknown as typeof HTMLElement.prototype.scrollTo;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  scrollRef = { current: null };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeMessages(count: number): ThreadMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `m${index}`,
    threadId: "thread",
    seq: index + 1,
    role: index % 2 === 0 ? "user" : "bot",
    createdAt: new Date(2026, 0, 1, 10, index).toISOString(),
    blocks: [{ kind: "text", text: `Message number ${index}` }],
  }));
}

function baseProps(messages: readonly ThreadMessage[]): ComponentProps<typeof Transcript> {
  return {
    scrollRef,
    scrollRequest: null,
    onScrollRequestHandled: vi.fn(),
    followRequest: 0,
    callHoldsSpeaker: false,
    artifactTarget: { botId: "bot" },
    transcript: foldPeerReplies(messages, { includePeerReceipts: true }),
    showToolActivity: false,
    olderCursor: null,
    unreadAfterSeq: null,
    loadingOlder: false,
    answerableAskIds: new Set<string>(),
    dismissableAskIds: new Set<string>(),
    running: false,
    workingBots: [],
    onLoadOlder: vi.fn(),
    onOpenBot: vi.fn(),
    onAnswer: vi.fn(),
    onReply: vi.fn(),
    onMarkUnread: vi.fn(),
    onQuote: vi.fn(),
    onReact: vi.fn(),
    onJumpToMessage: vi.fn(),
    onOpenPeerMessages: vi.fn(),
    peerBot: () => ({ name: "Atlas", color: "orange" }),
    onRefresh: vi.fn(),
    onBotChanged: vi.fn(),
    onAddRoutine: vi.fn(),
    voiceReady: false,
    speakingMessageId: null,
    onSpeak: vi.fn(),
    onOpenComputer: vi.fn(),
    onReleaseComputer: vi.fn(),
    rpc,
  };
}

function mockViewportHeight(height: number) {
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.dataset.testid === "transcript" ? height : 0;
  });
}

it("windows long threads when the scroll container has layout height and renders short threads directly", () => {
  mockViewportHeight(600);
  act(() => root.render(<Transcript {...baseProps(makeMessages(200))} />));
  expect(container.querySelector('[data-testid="transcript-virtual-list"]')).not.toBeNull();
  const mountedLong = container.querySelectorAll("[data-message-id]").length;
  expect(mountedLong).toBeGreaterThan(0);
  expect(mountedLong).toBeLessThan(60);

  act(() => root.render(<Transcript {...baseProps(makeMessages(20))} />));
  expect(container.querySelector('[data-testid="transcript-virtual-list"]')).toBeNull();
  expect(container.querySelectorAll("[data-message-id]")).toHaveLength(20);
});

it("falls back to mounting all rows when clientHeight is 0 in unmeasured DOMs", () => {
  act(() => root.render(<Transcript {...baseProps(makeMessages(80))} />));
  expect(container.querySelector('[data-testid="transcript-virtual-list"]')).toBeNull();
  expect(container.querySelectorAll("[data-message-id]")).toHaveLength(80);
});

it("scrolls an unmounted target row into the virtual window on scrollRequest", () => {
  mockViewportHeight(600);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(16_000);
  const messages = makeMessages(200);
  const props = baseProps(messages);
  act(() => root.render(<Transcript {...props} />));
  const scroller = scrollRef.current!;
  // Start near the bottom so early messages are virtualized out of the DOM.
  act(() => {
    scroller.scrollTo({ top: 14_000, behavior: "auto" });
  });
  expect(container.querySelector('[data-message-id="m5"]')).toBeNull();

  act(() => root.render(<Transcript {...props} scrollRequest={{ messageId: "m5", nonce: 1 }} />));
  expect(container.querySelector('[data-message-id="m5"]')).not.toBeNull();
  // Five rows of 72px and their 8px gaps above it, centered in 600px.
  expect(scroller.scrollTop).toBe(5 * 80 - (600 - 72) / 2);
  expect(props.onScrollRequestHandled).toHaveBeenCalledTimes(1);

  // A mounted row goes through the list too: its neighbours can still change height.
  act(() => root.render(<Transcript {...props} scrollRequest={{ messageId: "m7", nonce: 2 }} />));
  expect(scroller.scrollTop).toBe(7 * 80 - (600 - 72) / 2);
});

it("keeps a focused row mounted, with what was typed in it, while other rows are windowed", () => {
  mockViewportHeight(600);
  const messages = makeMessages(200);
  messages[199]!.blocks = [
    {
      kind: "ask",
      text: "Which city?",
      status: "pending",
      actions: [{ id: "paris", label: "Paris" }],
    },
  ];
  act(() =>
    root.render(<Transcript {...baseProps(messages)} answerableAskIds={new Set(["m199"])} />),
  );
  const scroller = scrollRef.current!;
  const row = (id: string) => container.querySelector(`[data-message-id="${id}"]`);
  const answer = () => row("m199")?.querySelector<HTMLInputElement>("input");
  act(() => {
    scroller.scrollTo({ top: 15_400 });
  });
  const other = [...row("m199")!.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Something else"),
  )!;
  act(() => {
    other.focus();
    other.click();
  });
  act(() => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(answer(), "Lisbon");
    answer()!.dispatchEvent(new Event("input", { bubbles: true }));
  });

  act(() => {
    scroller.scrollTo({ top: 0 });
  });
  expect(row("m0")).not.toBeNull();
  expect(row("m198")).toBeNull();
  expect(answer()?.value).toBe("Lisbon");

  act(() => {
    scroller.scrollTo({ top: 15_400 });
  });
  expect(answer()?.value).toBe("Lisbon");
});

it("jumps to a message between kept rows at both ends", () => {
  mockViewportHeight(600);
  const props = baseProps(makeMessages(200));
  act(() => root.render(<Transcript {...props} />));
  const scroller = scrollRef.current!;
  const row = (id: string) => container.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  act(() => row("m0")!.click());
  act(() => {
    scroller.scrollTo({ top: 15_400 });
  });
  act(() => row("m199")!.click());

  act(() => root.render(<Transcript {...props} scrollRequest={{ messageId: "m5", nonce: 1 }} />));
  expect(props.onScrollRequestHandled).toHaveBeenCalledTimes(1);
  expect(row("m0")).not.toBeNull();
  expect(row("m199")).not.toBeNull();
});

function pressChord(target: EventTarget, init: KeyboardEventInit) {
  act(() => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
    );
  });
}

it.each(["f", "a"])("mounts every row for the browser's Ctrl+%s", (key) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
  mockViewportHeight(600);
  act(() => root.render(<Transcript {...baseProps(makeMessages(200))} />));
  expect(container.querySelectorAll("[data-message-id]").length).toBeLessThan(60);
  pressChord(document.body, { key, ctrlKey: true });
  expect(container.querySelectorAll("[data-message-id]")).toHaveLength(200);
});

it("stays windowed for keys that are not the browser's find or a Select All of the page", () => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  mockViewportHeight(600);
  act(() => root.render(<Transcript {...baseProps(makeMessages(200))} />));
  // Ctrl+F moves the caret on a Mac.
  pressChord(document.body, { key: "f", ctrlKey: true });
  const field = document.createElement("textarea");
  document.body.append(field);
  pressChord(field, { key: "a", metaKey: true });
  // A file preview selects its own text.
  field.addEventListener("keydown", (event) => event.preventDefault());
  pressChord(field, { key: "f", metaKey: true });
  field.remove();
  vi.stubGlobal("rakazoDesktop", {});
  pressChord(document.body, { key: "f", metaKey: true });
  expect(container.querySelectorAll("[data-message-id]").length).toBeLessThan(60);
});

it("temporarily mounts all rows while in-chat Find is open and re-virtualizes on close", () => {
  mockViewportHeight(600);
  const props = baseProps(makeMessages(100));
  act(() =>
    root.render(
      <ChatFindOpenContext value={false}>
        <Transcript {...props} />
      </ChatFindOpenContext>,
    ),
  );
  expect(container.querySelectorAll("[data-message-id]").length).toBeLessThan(60);

  act(() =>
    root.render(
      <ChatFindOpenContext value={true}>
        <Transcript {...props} />
      </ChatFindOpenContext>,
    ),
  );
  expect(container.querySelectorAll("[data-message-id]")).toHaveLength(100);

  act(() =>
    root.render(
      <ChatFindOpenContext value={false}>
        <Transcript {...props} />
      </ChatFindOpenContext>,
    ),
  );
  expect(container.querySelectorAll("[data-message-id]").length).toBeLessThan(60);
});

it("keeps the message being read in place when Find mounts every row", () => {
  vi.useFakeTimers();
  mockViewportHeight(600);
  // Rows taller than the estimate, so mounting them moves everything below.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return { height: this.hasAttribute("data-index") ? 200 : 0 } as DOMRect;
  });
  // Far from the end, so the chat is not following and nothing clamps the scroll.
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(100_000);
  // A browser reports a scroll after the code that made it, not during.
  vi.mocked(HTMLElement.prototype.scrollTo).mockImplementation(function (
    this: HTMLElement,
    options?: ScrollToOptions | number,
  ) {
    this.scrollTop = (options as ScrollToOptions).top!;
    setTimeout(() => this.dispatchEvent(new Event("scroll")));
  });
  const props = baseProps(makeMessages(200));
  const render = (findOpen: boolean) =>
    act(() =>
      root.render(
        <ChatFindOpenContext value={findOpen}>
          <Transcript {...props} />
        </ChatFindOpenContext>,
      ),
    );
  const settle = () =>
    act(() => {
      vi.advanceTimersByTime(500);
    });
  render(false);
  const scroller = scrollRef.current!;
  act(() => {
    scroller.scrollTo({ top: 8_000 });
  });
  settle();
  const row = firstVisibleTranscriptRow(scroller)!;
  const fromTop = () => transcriptRowTop(row) - scroller.scrollTop;
  const before = fromTop();
  render(true);
  settle();
  expect(container.querySelectorAll("[data-message-id]")).toHaveLength(200);
  expect(fromTop()).toBe(before);
});

it("computes virtual row positions for Load earlier anchoring", () => {
  const scroller = document.createElement("div");
  scroller.scrollTop = 1_200;
  const wrapper = document.createElement("div");
  wrapper.dataset.virtualTop = "1150";
  const row = document.createElement("div");
  row.dataset.messageId = "m20";
  Object.defineProperty(row, "offsetTop", { value: 24 });
  Object.defineProperty(row, "offsetHeight", { value: 80 });
  wrapper.append(row);
  scroller.append(wrapper);

  expect(transcriptRowTop(row)).toBe(1_174);
  expect(firstVisibleTranscriptRow(scroller)).toBe(row);
});

it("keeps a row mounted when a short chat grows past the windowing threshold", () => {
  mockViewportHeight(600);
  act(() => root.render(<Transcript {...baseProps(makeMessages(40))} />));
  const row = container.querySelector('[data-message-id="m5"]');

  act(() => root.render(<Transcript {...baseProps(makeMessages(41))} />));
  expect(container.querySelector('[data-testid="transcript-virtual-list"]')).not.toBeNull();
  expect(container.querySelector('[data-message-id="m5"]')).toBe(row);
});

it("keeps a short chat's measured row heights when older messages load", () => {
  mockViewportHeight(600);
  const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
  rect.mockReturnValue({ height: 100 } as DOMRect);
  const messages = makeMessages(140);
  act(() => root.render(<Transcript {...baseProps(messages.slice(100))} />));

  // Anything measured from here on reads as unmeasured and falls back to the 72px estimate.
  rect.mockReturnValue({ height: 0 } as DOMRect);
  act(() => root.render(<Transcript {...baseProps(messages)} />));
  const list = container.querySelector<HTMLElement>('[data-testid="transcript-virtual-list"]');
  expect(list?.style.height).toBe(`${40 * 100 + 100 * 72 + 139 * 8}px`);
});
