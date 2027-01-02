import { createContext } from "react";
import { useMarkdownBlocks } from "./markdown-blocks";

export { hasReplyBreak } from "./markdown-blocks";

export const SplitReplyBubblesContext = createContext(false);

export const splitReplyBubblesPreference = {
  key: "rakazo.splitReplyBubbles",
  parse: (raw: string | null) => raw === "on",
  serialize: (enabled: boolean) => (enabled ? "on" : "off"),
};

/** Start a live reply in its first bubble so that adding another keeps the first mounted. */
export function useReplyBubbles(text: string, enabled: boolean, streaming: boolean) {
  const blocks = useMarkdownBlocks(text, enabled && "bubbles");
  return streaming || (blocks && blocks.length > 1) ? blocks : undefined;
}
