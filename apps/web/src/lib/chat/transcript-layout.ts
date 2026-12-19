import type { ThreadMessage } from "@rakazo/contracts";

export const TRANSCRIPT_CONTENT_PADDING = "px-4 md:px-[max(1.75rem,calc((100%_-_60rem)/2))]";

export function isStandaloneHandoff({ blocks }: Pick<ThreadMessage, "blocks">) {
  return (
    blocks[0]?.kind === "handoff" &&
    blocks.every((block, i) => i === 0 || block.kind === "file" || block.kind === "image")
  );
}

export function centeredMessageFrame(message: ThreadMessage) {
  // Keep the hover actions' room on the trailing side only, so a narrow column still centers what it
  // can without halving the handoff. Touch shows the actions below and needs no room.
  if (isStandaloneHandoff(message))
    return "relative ms-auto me-[max(6rem,calc((100%_-_39rem)/2))] w-full min-w-0 max-w-[min(88%,39rem)] [@media(hover:none)]:me-auto";
  // Leave equal room on both sides for the routine's three hover actions.
  if (message.blocks[0]?.kind === "routine_event")
    return "relative mx-auto min-w-0 max-w-[min(39rem,calc(100%_-_12rem))] [@media(hover:none)]:max-w-[min(88%,39rem)]";
}
