import type { ThreadMessage } from "@rakazo/contracts";

export const TRANSCRIPT_CONTENT_PADDING = "px-4 md:px-[max(1.75rem,calc((100%_-_60rem)/2))]";

export function isStandaloneHandoff({ blocks }: Pick<ThreadMessage, "blocks">) {
  return (
    blocks[0]?.kind === "handoff" &&
    blocks.every((block, i) => i === 0 || block.kind === "file" || block.kind === "image")
  );
}

export function isRoutineNotice({ blocks }: Pick<ThreadMessage, "blocks">) {
  return blocks[0]?.kind === "routine_event";
}

export function centeredMessageFrame(message: ThreadMessage) {
  // Keep the hover actions' room on the trailing side only, so a narrow column still centers what it
  // can without halving a handoff or routine notice. Touch shows the actions below and needs no room.
  if (isStandaloneHandoff(message) || isRoutineNotice(message))
    return "relative ms-auto me-[max(6rem,calc((100%_-_39rem)/2))] w-full min-w-0 max-w-[min(88%,39rem)] [@media(hover:none)]:me-auto";
}
