import type { ThreadMessage } from "@rakazo/contracts";
import { canMarkMessageUnread, isDeliveryMessage, isPeerReceiptBlocks } from "@rakazo/core";

type Point = { pageX: number; pageY: number };
const REPLY_DISTANCE = 56;
export const REPLY_OFFSET = 42;

// Carousels and embedded apps own their drags.
export function canSwipeToReply(
  message: Pick<ThreadMessage, "id" | "role" | "blocks" | "externalChat">,
) {
  return (
    !message.externalChat &&
    canMarkMessageUnread(message) &&
    message.role !== "system" &&
    !isDeliveryMessage(message.blocks) &&
    !isPeerReceiptBlocks(message.blocks) &&
    message.blocks.some(
      (block) =>
        block.kind === "text" ||
        block.kind === "channel_message" ||
        block.kind === "image" ||
        block.kind === "file",
    ) &&
    !message.blocks.some((block) => block.kind === "products" || block.kind === "app")
  );
}

export function createReplySwipe() {
  // Android Pressable can fire onPressIn again when the same finger slides back inside.
  // A rejected touch stays rejected until release or cancellation.
  let start: (Point & { distance: number }) | "rejected" | undefined;
  function cancel() {
    start = undefined;
  }
  function move(point: Point) {
    if (!start || start === "rejected") return 0;
    const dx = point.pageX - start.pageX;
    const dy = Math.abs(point.pageY - start.pageY);
    // Once a scroll or a left swipe wins, changing direction cannot turn it into a reply.
    if (dx < -8 || (dy > 8 && dy * 1.5 > dx)) {
      start = "rejected";
      return 0;
    }
    return dx > 10 ? Math.min(dx / start.distance, 1) * REPLY_OFFSET : 0;
  }
  return {
    start(point: Point, count: number, width: number) {
      // Leave the screen edge to back navigation and the chat drawer.
      if (count !== 1 || point.pageX <= 32) {
        start = "rejected";
        return;
      }
      // Short sent bubbles sit near the right edge. Keep a deliberate drag even there.
      start ??= {
        pageX: point.pageX,
        pageY: point.pageY,
        distance: Math.max(24, Math.min(REPLY_DISTANCE, width - point.pageX - 8)),
      };
    },
    move,
    cancel,
    end(point: Point) {
      const reply = move(point) >= REPLY_OFFSET;
      cancel();
      return reply;
    },
  };
}
