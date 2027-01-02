import type { MessageBlock } from "@rakazo/contracts";
import { MARKDOWN_CODE, splitMentionText } from "@rakazo/core";
import type { UserPart } from "@rakazo/core/user-markdown";
import { plainTextLinkParts, userMarkdown } from "@rakazo/core/user-markdown";

import type { ReactNode } from "react";
import { createContext, useMemo, useState } from "react";
import { containsRtlLetter, majorityDirection } from "./text-direction";

export type { UserPart } from "@rakazo/core/user-markdown";

export type LinkifiedTextProps = {
  children: string;
  parts?: UserPart[];
  renderText?: (text: string) => ReactNode;
  onOpenPage?: (pageId: string) => void;
};

/** The majority direction of a typed message's words. Code, addresses and mentions have no say. */
export function userTextDirection(
  text: string,
  mentions: Parameters<typeof splitMentionText>[1] = [],
) {
  if (!containsRtlLetter(text)) return "auto";
  // Only the address of a Markdown link is a link here, so its written label still counts.
  const words = splitMentionText(text.replace(MARKDOWN_CODE, " "), mentions)
    .filter((run) => !run.target)
    .flatMap((run) => plainTextLinkParts(run.text))
    .filter((part) => part.type !== "link")
    .map((part) => part.value);
  return majorityDirection(words.join(" "));
}

export function useUserMarkdown(blocks: readonly MessageBlock[] | undefined) {
  const [original, setOriginal] = useState(false);
  const formatted = useMemo(() => {
    const result = new Map<string, UserPart[]>();
    for (const block of blocks ?? []) {
      if (block.kind !== "text") continue;
      const parts = userMarkdown(block.text);
      if (parts) result.set(block.text, parts);
    }
    return result;
  }, [blocks]);
  return useMemo(
    () =>
      formatted.size
        ? {
            original,
            toggle: () => setOriginal((value) => !value),
            parts: (text: string) =>
              original
                ? [{ type: "text" as const, value: text, literal: true }]
                : (formatted.get(text) ?? userMarkdown(text)),
          }
        : undefined,
    [formatted, original],
  );
}

export const UserMarkdownContext = createContext<ReturnType<typeof useUserMarkdown>>(undefined);
