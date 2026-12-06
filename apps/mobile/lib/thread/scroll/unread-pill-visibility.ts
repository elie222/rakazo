import { voiceChatHoldsMessage } from "@rakazo/core";

export type InvertedCellLayout = { y: number; height: number };

export type UnreadAnchorVisibility = "above" | "visible" | "unknown";

type UnreadListItem =
  | { kind: "message"; message: { id: string } }
  | { kind: "voiceChat"; messages: readonly { id: string }[] };

/** Finds the index of the live inverted list item that carries `messageId`. */
export function findUnreadItemIndex(items: readonly UnreadListItem[], messageId: string): number {
  return items.findIndex((item) =>
    item.kind === "voiceChat"
      ? voiceChatHoldsMessage(item, messageId)
      : item.message.id === messageId,
  );
}

/**
 * Checks whether the visual top edge (the `New` divider or message start) of `targetItemIndex` in
 * an inverted FlatList sits off-screen above the viewport below `topInset`.
 *
 * In an inverted FlatList, `contentOffset.y = 0` is the visual bottom and `y` grows upward toward
 * older messages, so each cell's visual top edge is `layout.y + layout.height` and the viewport's
 * visible top edge below the floating header is `offset + viewportHeight - topInset`.
 *
 * This handles both:
 * - A single tall unread message (> 1 viewport tall at index 0), whose bottom is on screen while
 *   its visual top (`y + height`) is still above `visibleTopY`.
 * - Multi-message unread ranges where `targetItemIndex` is not rendered yet, by checking whether
 *   a newer measured cell (`index < targetItemIndex`) already extends past `visibleTopY`.
 */
export function evaluateInvertedUnreadVisibility({
  targetItemIndex,
  itemKeys,
  layouts,
  offset,
  viewportHeight,
  topInset,
}: {
  targetItemIndex: number;
  itemKeys: readonly string[];
  layouts: ReadonlyMap<string, InvertedCellLayout>;
  offset: number;
  viewportHeight: number;
  topInset: number;
}): UnreadAnchorVisibility {
  if (viewportHeight <= 0 || targetItemIndex < 0 || targetItemIndex >= itemKeys.length) {
    return "unknown";
  }
  const visibleTopY = offset + viewportHeight - topInset;
  const targetKey = itemKeys[targetItemIndex];
  const targetLayout = targetKey !== undefined ? layouts.get(targetKey) : undefined;
  if (targetLayout && targetLayout.height > 0) {
    const targetTopY = targetLayout.y + targetLayout.height;
    return targetTopY > visibleTopY + 1 ? "above" : "visible";
  }
  for (let index = 0; index < targetItemIndex; index += 1) {
    const key = itemKeys[index];
    const layout = key !== undefined ? layouts.get(key) : undefined;
    if (layout && layout.height > 0 && layout.y + layout.height > visibleTopY + 1) {
      return "above";
    }
  }
  return "unknown";
}
