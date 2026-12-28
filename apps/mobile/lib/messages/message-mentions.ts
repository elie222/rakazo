import type { MentionLink } from "@rakazo/chat-ui/native";
import { plainTextLinkParts } from "@rakazo/chat-ui/native";

import type { UserPart } from "@rakazo/chat-ui/user-markdown";
import type { MentionTextPart, UserMentionTarget } from "@rakazo/core";
import { splitMentionText } from "@rakazo/core";
import { createContext } from "react";

/** Colors and opens the bots a reply announces where its text names them. */
export const MessageMentionsContext = createContext<
  ((id: string) => MentionLink | undefined) | undefined
>(undefined);

/** Who a sent message's `@Name` can refer to. */
export const UserMentionsContext = createContext<
  | {
      targets: readonly UserMentionTarget[];
      onOpenBot: (botId: string, name: string) => void;
    }
  | undefined
>(undefined);

/**
 * A sent message cut into plain runs and mentions; a link, email address or page link is never
 * searched for names.
 */
export function textWithMentions(
  text: string,
  targets: readonly UserMentionTarget[],
  parts: readonly UserPart[] = plainTextLinkParts(text),
): MentionTextPart<UserMentionTarget>[] {
  return parts.flatMap((piece) =>
    piece.type === "text" && !piece.code && !piece.literal
      ? splitMentionText(piece.value, targets)
      : [{ text: piece.value }],
  );
}

/** The bots a sent message names, each once, in the order they first appear. */
export function mentionedBots(
  parts: readonly { target?: UserMentionTarget }[],
): Extract<UserMentionTarget, { kind: "bot" }>[] {
  const bots = new Map<string, Extract<UserMentionTarget, { kind: "bot" }>>();
  for (const part of parts)
    if (part.target?.kind === "bot" && !bots.has(part.target.id))
      bots.set(part.target.id, part.target);
  return [...bots.values()];
}

/** Opens a page a reply links as `[title](page:<pageId>)`. */
export const OpenPageContext = createContext<((pageId: string) => void) | undefined>(undefined);
