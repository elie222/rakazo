import type { MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { isOwnMessage } from "@rakazo/core";

type Framed = Pick<ThreadMessage, "blocks" | "role" | "author">;

const has = ({ blocks }: Pick<Framed, "blocks">, ...kinds: MessageBlock["kind"][]) =>
  blocks.some((block) => kinds.includes(block.kind));

/** A handoff's line already names both bots, so it takes no sender label. */
export const isHandoff = (message: Pick<Framed, "blocks">) => has(message, "handoff");

/** The width and place of a message's row, leaving room for the actions beside it. */
export function messageFrame(message: Framed, hasPages: boolean, meId?: string): string {
  // Equal space on both sides; in a narrow chat the leading side gives way first.
  if (has(message, "routine_event"))
    return "relative flex w-full min-w-0 before:flex-[1_999_8rem] after:flex-[1_0_8rem] [@media(hover:none)]:after:shrink-[999]";
  // Centered where it fits.
  if (isHandoff(message))
    return "relative ms-auto me-[max(8rem,calc((100%_-_72rem)/2))] w-full min-w-0 max-w-[72rem] [@media(hover:none)]:me-auto";
  if (has(message, "ask", "mcp_approval", "tool_question"))
    return "relative w-fit min-w-0 max-w-[min(calc(100%_-_8rem),48rem)] [@media(hover:none)]:max-w-3xl";
  // Product cards scroll across the transcript, wider than a bubble.
  if (has(message, "products"))
    return "relative w-full min-w-0 max-w-[calc(100%_-_8rem)] [@media(hover:none)]:max-w-none";
  const width = hasPages || has(message, "page", "computer", "phone_call") ? "w-full" : "w-fit";
  const limit = isOwnMessage(message, meId)
    ? "max-w-[min(84%,calc(100%_-_8rem),72rem)] [@media(hover:none)]:max-w-[min(84%,72rem)]"
    : "max-w-[min(88%,calc(100%_-_8rem),72rem)] [@media(hover:none)]:max-w-[min(88%,72rem)]";
  return `relative ${width} min-w-0 ${limit}`;
}
