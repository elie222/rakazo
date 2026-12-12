import { canPinMessage } from "@rakazo/core";

type Point = { pageX: number; pageY: number };
const REPLY_DISTANCE = 56;
export const REPLY_OFFSET = 42;

// Like pins, a swipe targets stored chat content. Carousels and embedded apps own their drags.
export function canSwipeToReply(message: Parameters<typeof canPinMessage>[0]) {
  return (
    canPinMessage(message) &&
    !message.blocks.some((block) => block.kind === "products" || block.kind === "app")
  );
}

export function createReplySwipe() {
  // Android Pressable can fire onPressIn again when the same finger slides back inside.
  // A rejected touch stays rejected until release or cancellation.
  let start: Point | "rejected" | undefined;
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
    return dx > 10 ? Math.min(dx / REPLY_DISTANCE, 1) * REPLY_OFFSET : 0;
  }
  return {
    start(point: Point, count: number) {
      // Leave the screen edge to back navigation and the chat drawer.
      if (count !== 1) start = "rejected";
      else start ??= point.pageX > 32 ? { pageX: point.pageX, pageY: point.pageY } : "rejected";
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
