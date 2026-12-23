import type { MentionLink } from "@rakazo/chat-ui/native";
import { linkBotTags, plainTextLinkParts } from "@rakazo/chat-ui/native";
import type { UserPart } from "@rakazo/chat-ui/user-markdown";
import type { MentionTextPart, UserMentionTarget } from "@rakazo/core";
import { resolvePersonaColorDef, splitMentionText } from "@rakazo/core";
import { createContext } from "react";
import type { MobileBot } from "../api/mobile-types";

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

// Archived names can block a shorter match but never become destinations.
export const ArchivedReplyBots = createContext<readonly Pick<MobileBot, "name">[] | null>([]);

/** Only tags found in this caption can open a chat, not arbitrary IDs in a reply. */
export function replyMentions(
  text: string,
  bots: readonly MobileBot[],
  onOpenBot: (id: string, name: string) => void,
  archived: readonly Pick<MobileBot, "name">[] | null,
) {
  if (!archived || !text.includes("@") || !bots.length) return undefined;
  // Keep ambiguous and archived names in the match so a shorter prefix cannot win.
  const byName = new Map<string, MobileBot | undefined>();
  for (const bot of bots) {
    const name = bot.name.trim().toLowerCase();
    byName.set(name, bot.archivedAt || name === "everyone" || byName.has(name) ? undefined : bot);
  }
  for (const bot of archived) byName.set(bot.name.trim().toLowerCase(), undefined);
  const targets = Array.from(byName.keys(), (name) => ({ name }));
  const tagged = new Map<string, MobileBot>();
  const markdown = linkBotTags(text, (part, link) =>
    splitMentionText(part, targets)
      .map(({ text, target }) => {
        const bot = target && byName.get(target.name);
        if (!bot) return text;
        tagged.set(bot.id, bot);
        return link(text, bot.id);
      })
      .join(""),
  );
  if (!tagged.size) return undefined;
  return {
    markdown,
    bots: [...tagged.values()],
    mentionLink(id: string) {
      const bot = tagged.get(id);
      if (!bot) return undefined;
      return {
        color: resolvePersonaColorDef(id, bot.color).hex,
        open: () => onOpenBot(id, bot.name),
      };
    },
  };
}

/** Opens a page a reply links as `[title](page:<pageId>)`. */
export const OpenPageContext = createContext<((pageId: string) => void) | undefined>(undefined);
