const NEAR_END_PX = 80;

export function transcriptIsNearEnd(
  element: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_END_PX;
}

/**
 * Whether a scroll that ends above the end is the reader leaving it. A chat that is changing size
 * also moves by itself: down when it is put at an end that then grows, up as its content shrinks.
 */
export function transcriptReaderLeft(
  previousScrollTop: number | null,
  scrollTop: number,
  resizing: boolean,
): boolean {
  if (previousScrollTop === null) return false;
  return resizing ? previousScrollTop - scrollTop >= NEAR_END_PX : scrollTop !== previousScrollTop;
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
 * Distance from the top of the transcript's scroll content to `row`, accounting for
 * virtualized rows positioned with `transform: translateY(...)`.
 */
export function transcriptRowTop(
  row: Pick<HTMLElement, "offsetTop"> & Partial<Pick<HTMLElement, "closest">>,
): number {
  const virtualRow = row.closest?.<HTMLElement>("[data-virtual-top]") ?? null;
  if (virtualRow) {
    const top = Number(virtualRow.dataset.virtualTop);
    if (Number.isFinite(top)) return top + row.offsetTop;
  }
  return row.offsetTop;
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
    if (transcriptRowTop(row) + row.offsetHeight > element.scrollTop) return row;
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
