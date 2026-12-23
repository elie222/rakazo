import type { MessageBlock } from "@rakazo/contracts";
import type { UserPart } from "@rakazo/core/user-markdown";
import { userMarkdown } from "@rakazo/core/user-markdown";

import type { ReactNode } from "react";
import { createContext, useMemo, useState } from "react";

export type { UserPart } from "@rakazo/core/user-markdown";

export type LinkifiedTextProps = {
  children: string;
  parts?: UserPart[];
  renderText?: (text: string) => ReactNode;
  onOpenPage?: (pageId: string) => void;
};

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
