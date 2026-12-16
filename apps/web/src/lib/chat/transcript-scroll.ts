import type { ThreadMessage } from "@rakazo/contracts";

export const NESTED_SCROLL = "[data-page-preview-scroll], .rk-table-scroll";

// Preserve the reply anchor for sorting and nested scrolling, but pause for cell selection.
export function pointerPausesFollowing({
  target,
  pointerType,
}: Pick<PointerEvent, "target" | "pointerType">) {
  if (!(target instanceof Element)) return true;
  if (target.closest("[data-page-preview-scroll]")) return !!target.closest("button, a, input");
  if (!target.closest(".rk-table-scroll")) return true;
  return (
    pointerType !== "touch" &&
    !!target.closest(".rk-table-scroll :is(td, th)") &&
    !target.closest("button, a, input")
  );
}

// A Find jump supersedes pending history anchoring. Ordinary scrolling keeps its delta.
export const findNavigation = new WeakMap<Element, symbol>();

export function isHeld(element: HTMLElement, heldAt: number | null): boolean {
  return heldAt !== null && Math.abs(element.scrollTop - heldAt) < 1;
}

export function transcriptIsNearEnd(
  element: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight < 80;
}

export function transcriptCanSnapAfterFrame(
  element: Pick<HTMLElement, "scrollTop"> | null,
  queuedElement: Pick<HTMLElement, "scrollTop">,
  queuedScrollTop: number,
): boolean {
  return element === queuedElement && queuedElement.scrollTop === queuedScrollTop;
}

/** An opened handoff can grow again as media loads. Sending or jumping to latest ends that read. */
export function trackHandoffResizes() {
  const rows = new WeakMap<Element, { count: number; height: number; epoch: number }>();
  let epoch = 0;
  return {
    resume() {
      epoch++;
    },
    resize({ target }: ResizeObserverEntry) {
      const panels = target.querySelectorAll<HTMLElement>("[data-handoff-body]:not([hidden])");
      const count = panels.length;
      let height = 0;
      for (const panel of panels) height += panel.offsetHeight;
      const previous = rows.get(target);
      if (!count) {
        if (rows.delete(target)) return "shrank";
        return;
      }
      if (!previous || count > previous.count) {
        rows.set(target, { count, height, epoch });
        return "opened";
      }
      rows.set(target, { count, height, epoch: previous.epoch });
      if (count < previous.count || height < previous.height) return "shrank";
      if (height > previous.height) return previous.epoch === epoch ? "grew" : "resumed";
    },
  };
}

export function transcriptMovedDown(previousScrollTop: number | null, scrollTop: number): boolean {
  return previousScrollTop !== null && scrollTop >= previousScrollTop;
}

/**
 * The first message row at or below the scroll position: the anchor a prepend
 * must hold steady. Content appended at the bottom moves no row, so anchoring
 * on the row keeps the adjustment free of that growth.
 */
export function firstVisibleTranscriptRow(
  element: Pick<HTMLElement, "querySelectorAll" | "scrollTop"> | null,
): HTMLElement | null {
  if (!element) return null;
  for (const row of element.querySelectorAll<HTMLElement>("[data-message-id]")) {
    if (row.offsetTop + row.offsetHeight > element.scrollTop) return row;
  }
  return null;
}

/**
 * Where following a reply must stop so its first row stays at the top of the viewport, or null
 * while the whole reply still fits and following can go on to the end.
 */
export function replyStartScrollTop(
  element: Pick<
    HTMLElement,
    "scrollHeight" | "scrollTop" | "clientHeight" | "getBoundingClientRect"
  >,
  row: Pick<HTMLElement, "getBoundingClientRect">,
  scrollPaddingTop: number,
): number | null {
  const top =
    row.getBoundingClientRect().top -
    element.getBoundingClientRect().top +
    element.scrollTop -
    scrollPaddingTop;
  return element.scrollHeight - element.clientHeight > top ? Math.max(0, top) : null;
}

/** The first reply row shown after the last of the messages in `before`; older history never counts. */
export function firstReplyRow(
  element: HTMLElement,
  messages: ThreadMessage[],
  before: ReadonlySet<string> | null,
): HTMLElement | null {
  if (!before) return null;
  const start = messages.findLastIndex((message) => before.has(message.id)) + 1;
  for (const message of messages.slice(start)) {
    if (message.role === "user") continue;
    const row = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(message.id)}"]`);
    if (row) return row;
  }
  return null;
}
