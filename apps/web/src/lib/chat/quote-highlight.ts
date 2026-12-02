import { findQuotedRange } from "./quote-range";

/** The name the passage is registered under; styles.css paints it. */
export const QUOTE_HIGHLIGHT = "rk-quote-jump";
/** The number the passage's colour is scaled by in styles.css, from 0 (clear) to 1 (full). */
const STRENGTH = "--rk-quote-flash";
/** The passage's own text colour, which the highlight's text colour fades back to. */
const TEXT = "--rk-quote-text";
const HOST_ATTRIBUTE = "data-quote-jump";
/** How long the passage stays lit before it fades. */
const HOLD_MS = 2_000;
const FADE_MS = 500;
export const QUOTE_HIGHLIGHT_MS = HOLD_MS + FADE_MS;

/**
 * Scrolls `viewport` so the passage sits in its middle when any of it is outside, or so its start
 * sits at the top when it is taller than the viewport. A row taller than the viewport, centered
 * as a whole, can otherwise leave the passage off screen while it is lit. The viewport's top
 * scroll padding (the room under a floating header) does not count as in view.
 */
export function revealPassage(viewport: Element, range: Range) {
  if (typeof range.getBoundingClientRect !== "function") return;
  const passage = range.getBoundingClientRect();
  const box = viewport.getBoundingClientRect();
  const covered = Number.parseFloat(getComputedStyle(viewport).scrollPaddingTop) || 0;
  const view = { top: box.top + covered, bottom: box.bottom, height: box.height - covered };
  if (passage.top >= view.top && passage.bottom <= view.bottom) return;
  const top =
    passage.height > view.height
      ? passage.top - view.top
      : passage.top + passage.height / 2 - (view.top + view.height / 2);
  viewport.scrollBy({ top });
}

function supported() {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

/**
 * Lights the passage a quote was taken from once, holds it, then fades it out, without touching
 * the rendered text: the passage is a range registered with the CSS Custom Highlight API. Returns
 * a function that ends it early (it also ends by itself), or null when nothing was painted: the
 * browser lacks the API, the passage is not in the message, or anything threw. The caller then
 * flashes the whole row instead. Reduced motion holds it for the same time and drops the fade.
 * `reveal` receives the passage once it is lit, so the caller can bring it into view.
 */
export function highlightQuotedText(
  row: ParentNode,
  messageId: string,
  quote: string,
  { reducedMotion, reveal }: { reducedMotion: boolean; reveal?: (range: Range) => void },
): (() => void) | null {
  if (!supported()) return null;
  let host: Element | null = null;
  let highlight: Highlight | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let animation: Animation | null = null;
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    try {
      animation?.cancel();
      host?.removeAttribute(HOST_ATTRIBUTE);
      if (host instanceof HTMLElement) host.style.removeProperty(TEXT);
      // A newer passage may hold the name by now; only remove our own.
      if (highlight && CSS.highlights.get(QUOTE_HIGHLIGHT) === highlight) {
        CSS.highlights.delete(QUOTE_HIGHLIGHT);
      }
    } catch {
      // Nothing left to undo.
    }
  };
  try {
    const range = findQuotedRange(row, messageId, quote);
    const container = range?.commonAncestorContainer;
    host =
      (container instanceof Element ? container : container?.parentElement)?.closest(
        "[data-quote-message-id]",
      ) ?? null;
    if (!range || !host) return null;
    highlight = new Highlight(range);
    CSS.highlights.set(QUOTE_HIGHLIGHT, highlight);
    // The style rule exists only while the passage is shown: a page-wide highlight rule makes
    // every style change on the page restyle all elements.
    if (host instanceof HTMLElement) {
      const words = container instanceof Element ? container : container?.parentElement;
      host.style.setProperty(TEXT, getComputedStyle(words ?? host).color);
    }
    host.setAttribute(HOST_ATTRIBUTE, "");
    reveal?.(range);
    if (!reducedMotion && typeof host.animate === "function") {
      // The passage's own pseudo-element cannot be animated, so its colours follow a number
      // inherited from the body, and the number is what fades, once, after the hold.
      animation = host.animate(
        [
          { [STRENGTH]: "1", offset: 0 },
          { [STRENGTH]: "1", offset: HOLD_MS / QUOTE_HIGHLIGHT_MS },
          { [STRENGTH]: "0", offset: 1 },
        ],
        { duration: QUOTE_HIGHLIGHT_MS, fill: "forwards" },
      );
    }
    timer = setTimeout(end, reducedMotion ? HOLD_MS : QUOTE_HIGHLIGHT_MS);
    return end;
  } catch {
    end();
    return null;
  }
}
