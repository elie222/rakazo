// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  highlightQuotedText,
  QUOTE_HIGHLIGHT,
  QUOTE_HIGHLIGHT_MS,
  revealPassage,
} from "./quote-highlight";

class FakeHighlight {
  ranges: Range[];
  constructor(...ranges: Range[]) {
    this.ranges = ranges;
  }
}

let row: HTMLDivElement;
let body: HTMLElement;
let registry: Map<string, FakeHighlight>;
let animate: ReturnType<typeof vi.fn>;
let cancel: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  registry = new Map();
  vi.stubGlobal("Highlight", FakeHighlight);
  vi.stubGlobal("CSS", { highlights: registry, escape: (value: string) => value });
  cancel = vi.fn();
  animate = vi.fn(() => ({ cancel }));
  HTMLElement.prototype.animate = animate as unknown as HTMLElement["animate"];
  row = document.createElement("div");
  row.innerHTML =
    '<div data-quote-message-id="m1"><p>the <strong>launch</strong> moves to friday</p></div>';
  body = row.firstElementChild as HTMLElement;
  document.body.append(row);
});

afterEach(() => {
  row.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as { animate?: unknown }).animate;
});

const show = (quote = "launch moves", reducedMotion = false, id = "m1") =>
  highlightQuotedText(row, id, quote, { reducedMotion });

it("registers a highlight holding only the quoted passage", () => {
  expect(show()).toBeTypeOf("function");
  const highlight = registry.get(QUOTE_HIGHLIGHT);
  expect(highlight?.ranges).toHaveLength(1);
  expect(highlight?.ranges[0]?.toString()).toBe("launch moves");
  expect(body.hasAttribute("data-quote-jump")).toBe(true);
  expect(row.hasAttribute("data-quote-jump")).toBe(false);
  // The rendered text is left alone.
  expect(row.querySelector("mark, span")).toBeNull();
  expect(body.innerHTML).toBe("<p>the <strong>launch</strong> moves to friday</p>");
});

it("lights the passage at once, holds it for two seconds, then fades it out over half a second", () => {
  show();
  expect(animate).toHaveBeenCalledOnce();
  const [frames, timing] = animate.mock.calls[0] as [
    Record<string, string | number>[],
    KeyframeEffectOptions,
  ];
  expect(frames).toEqual([
    { "--rk-quote-flash": "1", offset: 0 },
    { "--rk-quote-flash": "1", offset: 0.8 },
    { "--rk-quote-flash": "0", offset: 1 },
  ]);
  expect(timing).toMatchObject({ duration: 2_500 });
  expect(timing.iterations ?? 1).toBe(1);
  expect(QUOTE_HIGHLIGHT_MS).toBe(2_500);
});

it("holds the passage without fading for two seconds when the reader prefers less motion", () => {
  show("launch moves", true);
  expect(animate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_999);
  expect(registry.has(QUOTE_HIGHLIGHT)).toBe(true);
  expect(body.hasAttribute("data-quote-jump")).toBe(true);
  vi.advanceTimersByTime(1);
  expect(registry.has(QUOTE_HIGHLIGHT)).toBe(false);
  expect(body.hasAttribute("data-quote-jump")).toBe(false);
});

it("clears when asked to, once, and does not remove a newer passage", () => {
  const first = show("launch moves");
  first?.();
  expect(registry.has(QUOTE_HIGHLIGHT)).toBe(false);
  expect(body.hasAttribute("data-quote-jump")).toBe(false);

  const second = show("friday");
  first?.();
  vi.advanceTimersByTime(QUOTE_HIGHLIGHT_MS);
  // The first one's timer was cancelled by its own clear, so only the second ended here.
  expect(registry.has(QUOTE_HIGHLIGHT)).toBe(false);
  second?.();
  expect(cancel).toHaveBeenCalledTimes(2);
});

it("paints nothing, and says so, when the passage is not in the message", () => {
  expect(show("moves to monday")).toBeNull();
  expect(show("launch", false, "other")).toBeNull();
  expect(registry.size).toBe(0);
  expect(body.hasAttribute("data-quote-jump")).toBe(false);
});

/** A viewport at 100 to 700 on screen whose top 80 pixels sit under the floating header. */
function headerViewport() {
  const viewport = document.createElement("div");
  viewport.style.scrollPaddingTop = "80px";
  viewport.getBoundingClientRect = () => DOMRect.fromRect({ y: 100, height: 600 });
  viewport.scrollBy = vi.fn() as unknown as HTMLElement["scrollBy"];
  return viewport;
}

const passageAt = (y: number, height: number) =>
  ({ getBoundingClientRect: () => DOMRect.fromRect({ y, height }) }) as unknown as Range;

it("brings the start of a passage taller than the viewport just below the header", () => {
  const viewport = headerViewport();
  revealPassage(viewport, passageAt(900, 1000));
  expect(viewport.scrollBy).toHaveBeenCalledWith({ top: 720 });
});
