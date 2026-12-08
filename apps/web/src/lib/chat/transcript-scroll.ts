export function transcriptIsNearEnd(
  element: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight < 80;
}

/** Near the bottom of a jumped window (within one viewport, at least 160px) to prefetch newer pages. */
export function transcriptIsNearNewerEdge(
  element: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
): boolean {
  const threshold = Math.max(element.clientHeight, 160);
  return element.scrollHeight - element.scrollTop - element.clientHeight < threshold;
}

export function transcriptCanSnapAfterFrame(
  element: Pick<HTMLElement, "scrollTop"> | null,
  queuedElement: Pick<HTMLElement, "scrollTop">,
  queuedScrollTop: number,
): boolean {
  return element === queuedElement && queuedElement.scrollTop === queuedScrollTop;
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
export function firstVisibleReplyRow(
  element: HTMLElement,
  messages: readonly { id: string; role: string }[],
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

export function isTranscriptScrollHeld(element: HTMLElement, heldAt: number | null): boolean {
  return heldAt !== null && Math.abs(element.scrollTop - heldAt) < 1;
}
