// @vitest-environment jsdom
import { useTimeout } from "@rakazo/chat-ui/hooks";
import type { ThreadMessage } from "@rakazo/contracts";
import type { RefObject } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { previewMessageText } from "../chat-shared";
import { TranscriptMinimap } from "./transcript-minimap";

let host: HTMLDivElement;
let scroller: HTMLDivElement;
let root: Root;

function msg(id: string, role: "user" | "bot", text: string): ThreadMessage {
  return {
    id,
    threadId: "thread-1",
    seq: Number(id.replace(/\D/g, "")) || 1,
    role,
    createdAt: "2026-08-16T00:00:01.000Z",
    blocks: [{ kind: "text", text }],
  };
}

function setMetrics(
  el: HTMLElement,
  {
    clientWidth,
    clientHeight,
    scrollHeight,
    scrollTop = 0,
  }: { clientWidth: number; clientHeight: number; scrollHeight: number; scrollTop?: number },
) {
  Object.defineProperty(el, "clientWidth", { configurable: true, value: clientWidth });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: clientHeight });
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: scrollHeight });
  el.scrollTop = scrollTop;
}

function addRow(id: string, top: number): HTMLDivElement {
  const row = document.createElement("div");
  row.dataset.messageId = id;
  row.getBoundingClientRect = () => ({ top, bottom: top + 60, height: 60 }) as DOMRect;
  row.animate = vi.fn();
  scroller.append(row);
  return row;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  host = document.createElement("div");
  scroller = document.createElement("div");
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 }) as DOMRect;
  scroller.scrollTo = vi.fn();
  host.append(scroller);
  document.body.append(host);
  const mount = document.createElement("div");
  host.append(mount);
  root = createRoot(mount);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const conversation = [
  msg("u1", "user", "Plan a three-day Kyoto itinerary"),
  msg("b1", "bot", "Day 1: Higashiyama and Kiyomizu-dera"),
  msg("u2", "user", "Add coffee shops near Gion"),
  msg("b2", "bot", "Here are three roasters"),
  msg("u3", "user", "Estimate rail pass costs"),
  msg("b3", "bot", "IC card is cheaper than JR Pass"),
];

it("stays hidden when the viewport is narrow or the transcript does not scroll", () => {
  const scrollRef: RefObject<HTMLDivElement | null> = { current: scroller };
  setMetrics(scroller, { clientWidth: 500, clientHeight: 600, scrollHeight: 1500 });
  act(() =>
    root.render(
      <TranscriptMinimap
        scrollRef={scrollRef}
        messages={conversation}
        preview={previewMessageText}
        useTimer={useTimeout}
        onBeforeJump={vi.fn()}
        onJumpFallback={vi.fn()}
      />,
    ),
  );
  expect(host.querySelector('[data-testid="transcript-minimap"]')).toBeNull();

  setMetrics(scroller, { clientWidth: 1000, clientHeight: 600, scrollHeight: 640 });
  act(() =>
    root.render(
      <TranscriptMinimap
        scrollRef={scrollRef}
        messages={[...conversation]}
        preview={previewMessageText}
        useTimer={useTimeout}
        onBeforeJump={vi.fn()}
        onJumpFallback={vi.fn()}
      />,
    ),
  );
  expect(host.querySelector('[data-testid="transcript-minimap"]')).toBeNull();
});

it("renders user prompt turns, expands on focus, collapses on Escape, and scrolls directly to mounted rows", () => {
  const scrollRef: RefObject<HTMLDivElement | null> = { current: scroller };
  setMetrics(scroller, {
    clientWidth: 1024,
    clientHeight: 600,
    scrollHeight: 1800,
    scrollTop: 300,
  });
  const row1 = addRow("u1", -120);
  addRow("u2", 80);
  addRow("u3", 520);

  const onBeforeJump = vi.fn();
  const onJumpFallback = vi.fn();
  act(() =>
    root.render(
      <TranscriptMinimap
        scrollRef={scrollRef}
        messages={conversation}
        preview={previewMessageText}
        useTimer={useTimeout}
        onBeforeJump={onBeforeJump}
        onJumpFallback={onJumpFallback}
      />,
    ),
  );

  const nav = host.querySelector<HTMLElement>('[data-testid="transcript-minimap"]');
  expect(nav).not.toBeNull();
  expect(nav?.dataset.open).toBe("false");

  const items = nav!.querySelectorAll<HTMLButtonElement>("[data-minimap-item]");
  expect(Array.from(items).map((button) => button.textContent)).toEqual([
    "Plan a three-day Kyoto itinerary",
    "Add coffee shops near Gion",
    "Estimate rail pass costs",
  ]);
  expect(items[1]!.getAttribute("aria-current")).toBe("location");

  // Keyboard focus opens the outline; Escape closes it.
  act(() => items[0]!.focus());
  expect(nav?.dataset.open).toBe("true");
  act(() => {
    nav!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(nav?.dataset.open).toBe("false");

  // Clicking a mounted turn pauses following, scrolls scroller directly, flashes the row, and skips network fallback.
  act(() => items[0]!.click());
  expect(onBeforeJump).toHaveBeenCalledWith(300);
  expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 180, behavior: "smooth" });
  expect(row1.animate).toHaveBeenCalled();
  expect(onJumpFallback).not.toHaveBeenCalled();
});

it("falls back to onJumpFallback when the target row is not mounted", () => {
  const scrollRef: RefObject<HTMLDivElement | null> = { current: scroller };
  setMetrics(scroller, {
    clientWidth: 1024,
    clientHeight: 600,
    scrollHeight: 1800,
    scrollTop: 300,
  });
  addRow("u2", 80);
  addRow("u3", 520);

  const onJumpFallback = vi.fn();
  act(() =>
    root.render(
      <TranscriptMinimap
        scrollRef={scrollRef}
        messages={conversation}
        preview={previewMessageText}
        useTimer={useTimeout}
        onBeforeJump={vi.fn()}
        onJumpFallback={onJumpFallback}
      />,
    ),
  );

  const first = host.querySelector<HTMLButtonElement>('[data-minimap-item="u1"]');
  act(() => first!.click());
  expect(onJumpFallback).toHaveBeenCalledWith("u1");
});

it("keeps the outline open when the pointer leaves while keyboard focus remains inside", () => {
  vi.useFakeTimers();
  try {
    const scrollRef: RefObject<HTMLDivElement | null> = { current: scroller };
    setMetrics(scroller, {
      clientWidth: 1024,
      clientHeight: 600,
      scrollHeight: 1800,
      scrollTop: 300,
    });
    addRow("u1", -120);
    addRow("u2", 80);
    addRow("u3", 520);

    act(() =>
      root.render(
        <TranscriptMinimap
          scrollRef={scrollRef}
          messages={conversation}
          preview={previewMessageText}
          useTimer={useTimeout}
          onBeforeJump={vi.fn()}
          onJumpFallback={vi.fn()}
        />,
      ),
    );

    const nav = host.querySelector<HTMLElement>('[data-testid="transcript-minimap"]')!;
    const first = nav.querySelector<HTMLButtonElement>('[data-minimap-item="u1"]')!;
    act(() => first.focus());
    expect(nav.dataset.open).toBe("true");

    act(() => {
      nav.dispatchEvent(
        new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }),
      );
    });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(nav.dataset.open).toBe("true");

    act(() => first.blur());
    expect(nav.dataset.open).toBe("false");
  } finally {
    vi.useRealTimers();
  }
});

it("reveals the outline when an existing child expands and makes the transcript overflow", () => {
  const callbacks: ResizeObserverCallback[] = [];
  const observed = new Set<Element>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(cb);
      }
      observe(el: Element) {
        observed.add(el);
      }
      unobserve(el: Element) {
        observed.delete(el);
      }
      disconnect() {
        observed.clear();
      }
    },
  );
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });

  const scrollRef: RefObject<HTMLDivElement | null> = { current: scroller };
  setMetrics(scroller, { clientWidth: 1024, clientHeight: 600, scrollHeight: 620 });
  const card = addRow("u1", 40);
  addRow("u2", 200);
  addRow("u3", 360);

  act(() =>
    root.render(
      <TranscriptMinimap
        scrollRef={scrollRef}
        messages={conversation}
        preview={previewMessageText}
        useTimer={useTimeout}
        onBeforeJump={vi.fn()}
        onJumpFallback={vi.fn()}
      />,
    ),
  );
  expect(host.querySelector('[data-testid="transcript-minimap"]')).toBeNull();
  expect(observed.has(card)).toBe(true);

  setMetrics(scroller, { clientWidth: 1024, clientHeight: 600, scrollHeight: 1400 });
  act(() => {
    for (const cb of callbacks) cb([], {} as ResizeObserver);
  });
  expect(host.querySelector('[data-testid="transcript-minimap"]')).not.toBeNull();
});

it("refreshes the cached rows when a collapsed card expands and mounts nested prompt rows", () => {
  const callbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: ResizeObserverCallback) {
        callbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });

  const scrollRef: RefObject<HTMLDivElement | null> = { current: scroller };
  setMetrics(scroller, {
    clientWidth: 1024,
    clientHeight: 600,
    scrollHeight: 1800,
    scrollTop: 300,
  });
  const voiceCardShell = document.createElement("div");
  scroller.append(voiceCardShell);
  addRow("u1", -300);
  addRow("u3", 600);

  act(() =>
    root.render(
      <TranscriptMinimap
        scrollRef={scrollRef}
        messages={conversation}
        preview={previewMessageText}
        useTimer={useTimeout}
        onBeforeJump={vi.fn()}
        onJumpFallback={vi.fn()}
      />,
    ),
  );
  expect(host.querySelector('[data-minimap-item="u1"]')?.getAttribute("aria-current")).toBe(
    "location",
  );

  // Expanding a collapsed VoiceChatCard mounts `u2` inside `voiceCardShell` and resizes the card.
  const nestedRow = document.createElement("div");
  nestedRow.dataset.messageId = "u2";
  nestedRow.getBoundingClientRect = () => ({ top: 80, bottom: 140, height: 60 }) as DOMRect;
  voiceCardShell.append(nestedRow);
  act(() => {
    for (const cb of callbacks) cb([], {} as ResizeObserver);
  });

  expect(host.querySelector('[data-minimap-item="u2"]')?.getAttribute("aria-current")).toBe(
    "location",
  );
});
