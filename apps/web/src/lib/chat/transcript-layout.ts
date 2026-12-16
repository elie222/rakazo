import type { ThreadMessage } from "@rakazo/contracts";

export const TRANSCRIPT_CONTENT_PADDING = "px-4 md:px-[max(1.75rem,calc((100%_-_60rem)/2))]";

export function isStandaloneHandoff({ blocks }: Pick<ThreadMessage, "blocks">) {
  return blocks.length === 1 && blocks[0]?.kind === "handoff";
}
