import type { BotMessageIntent, MessageBlock } from "@rakazo/contracts";
import { mentionSpans } from "../composer/group-mentions.js";
import { noteLastToolStep } from "../messages/events.js";
import { truncatePlainText } from "../messages/markdown-plain.js";
import { withoutMarkdownCode } from "../messages/page-links.js";
import { isToolActivityBlock } from "../runs/tool-activity.js";

export const BOT_MESSAGE_MAX_LENGTH = 8_000;

/** Bots that hit the limit tend to resend the text in chunks; the error steers them to files. */
export const BOT_MESSAGE_TOO_LONG = `message exceeds the ${BOT_MESSAGE_MAX_LENGTH} character limit. Nothing was sent. Save long content to a file and send it with files instead of splitting it across messages.`;

/**
 * How many bot-started deliveries may chain before the next one is refused. Messaging is
 * fire-and-forget, so without it two bots could reply to each other forever. It is set far above
 * any real handoff so it only stops a runaway loop. A person's own message always starts a
 * fresh chain at hop 0.
 */
export const BOT_MESSAGE_MAX_HOPS = 100;

/** Cap total description characters across the rendered teammate directory. */
export const BOT_DIRECTORY_DESCRIPTIONS_MAX_LENGTH = 8_000;

export interface BotAddress {
  id: string;
  name: string;
  description?: string;
}

export function clampBotMessage(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= BOT_MESSAGE_MAX_LENGTH
    ? trimmed
    : `${truncatePlainText(trimmed, BOT_MESSAGE_MAX_LENGTH - 1).trimEnd()}…`;
}

/**
 * The hop a delivery gets when the sender was itself woken at `sourceHop`: how deep the
 * bot-started chain is. A person's own message starts a fresh chain at hop 0.
 */
export function nextBotMessageHop(sourceHop: number | undefined): number {
  return Number.isInteger(sourceHop) && (sourceHop as number) > 0 ? (sourceHop as number) + 1 : 1;
}

export function botMessageHopExhausted(hop: number): boolean {
  return hop > BOT_MESSAGE_MAX_HOPS;
}

export type BotMessageContext = Extract<MessageBlock, { kind: "bot_message_received" }>;

export function botMessageContext(blocks: readonly MessageBlock[]): BotMessageContext | undefined {
  return blocks.find((block): block is BotMessageContext => block.kind === "bot_message_received");
}

/**
 * A teammate's update: a status, FYI or result that does not answer a request or question this
 * bot sent. Nobody waits for the turn it starts, so the turn ends quiet: the written reply folds
 * under the run's work, and the chat is not marked unread. A reply to this bot's own request is
 * the result the user asked for and always shows.
 */
export function isQuietPeerUpdate(
  intent: BotMessageIntent | undefined,
  repliesToRequest = false,
): boolean {
  return (intent === "fyi" || intent === "status" || intent === "result") && !repliesToRequest;
}

/**
 * A teammate's request or question that does not reply to a request or question of this bot.
 * Its answer goes back to the sender, so once it has the answer the turn ends quiet. One that
 * replies to this bot's own request or question can hold what the user asked for, so it always
 * shows; a follow-up to a result this bot sent is the next round of the same exchange and stays
 * quiet.
 */
export function isQuietPeerRequest(
  intent: BotMessageIntent | undefined,
  repliesToOwnRequest = false,
): boolean {
  return (
    (intent === undefined || intent === "request" || intent === "question") && !repliesToOwnRequest
  );
}

export function botMessageAllowsSilence(
  intent: BotMessageIntent | undefined,
  repliesToRequest = false,
): boolean {
  return isQuietPeerUpdate(intent, repliesToRequest);
}

/**
 * What a delegated reply keeps in its own chat when the requester receives the text as the
 * run's result: only the work the run did. The text reaches the user through the requester,
 * and the exchange stays readable in the chat's peer messages. Undefined when the reply holds
 * anything else, such as a file, an image or a card, which keeps the whole reply visible.
 */
export function quietDelegatedReplyBlocks(
  blocks: readonly MessageBlock[],
): MessageBlock[] | undefined {
  if (!blocks.every((block) => block.kind === "text" || isToolActivityBlock(block)))
    return undefined;
  return blocks
    .filter(isToolActivityBlock)
    .map((block) => (block.kind === "steps" ? { ...block, peerInline: true as const } : block));
}

/** Keep the actual work of a quiet teammate update, with any reply as its last step's note. */
export function foldedPeerUpdateBlocks(
  blocks: readonly MessageBlock[],
): MessageBlock[] | undefined {
  const kept = quietDelegatedReplyBlocks(blocks);
  if (!kept?.some((block) => block.kind === "steps")) return kept;
  const text = blocks
    .flatMap((block) => (block.kind === "text" ? [block.text.trim()] : []))
    .filter(Boolean)
    .join("\n\n");
  if (!text) return kept;
  // Keep the final words identifiable without learning any working notes they join.
  const folded = noteLastToolStep(kept, text);
  const index = folded.findLastIndex((block) => block.kind === "steps");
  const stepBlock = folded[index];
  if (stepBlock?.kind === "steps") folded[index] = { ...stepBlock, peerReply: text };
  return folded;
}

/**
 * The member a reply hands the next step to: the last member it @mentions, anywhere in its prose,
 * as a person's @mention wakes a bot. `text` is the paragraph that names them. Code and hidden
 * comments show nothing to act on. A name two members share addresses neither.
 */
export function addressedBot<T extends BotAddress>(
  bubbles: readonly string[],
  bots: readonly T[],
): { bot: T; text: string } | undefined {
  const names = bots.map((bot) => bot.name);
  let found:
    | { start: number; end: number; line: string; lines: string[]; index: number }
    | undefined;
  const blank = (hidden: string) => hidden.replace(/[^\n]/g, "#");
  // Each bubble renders on its own, so an open code block in one cannot hide the next.
  for (const bubble of bubbles) {
    const original = bubble.replace(/\r\n?/g, "\n");
    // Code first, so comment syntax shown as code is not read as a comment. Comments and link
    // targets are not shown, so a name in them addresses nobody.
    const shown = withoutMarkdownCode(original)
      .replace(/<!--[\s\S]*?(?:-->|$)/g, blank)
      .replace(
        /\]\([^)\n]*\)|<[a-z][a-z0-9+.-]{0,31}:[^>\s]*>|\b[a-z][a-z0-9+.-]{0,31}:\/\/\S+/gi,
        blank,
      )
      .split("\n");
    const lines = original.split("\n");
    // Indented code starts only after a blank line; an indented line within a paragraph is prose.
    let afterBreak = true;
    for (const [index, raw] of shown.entries()) {
      const indentedCode: boolean = afterBreak && /^( {4}|\t)/.test(raw);
      afterBreak = !raw.trim() || indentedCode;
      if (indentedCode) continue;
      const span = mentionSpans(raw, names).at(-1);
      if (span) {
        found = { start: span.start, end: span.end, line: raw, lines, index };
      }
    }
  }
  if (!found) return undefined;
  const { start, end, line } = found;
  const text = paragraph(found.lines, found.index);
  // Resolved with the same matcher, so every case variant it accepts names its member.
  const named = bots.filter((bot) =>
    mentionSpans(line, [bot.name]).some(
      (mention) => mention.start === start && mention.end === end,
    ),
  );
  return named.length === 1 ? { bot: named[0]!, text } : undefined;
}

/** The lines around `index` up to the nearest blank line on each side. */
function paragraph(lines: readonly string[], index: number): string {
  let first = index;
  let last = index;
  while (first > 0 && lines[first - 1]!.trim()) first--;
  while (last < lines.length - 1 && lines[last + 1]!.trim()) last++;
  return lines
    .slice(first, last + 1)
    .join("\n")
    .trim();
}

/** Resolve by id first, then an unambiguous exact name, then case-insensitively. */
export function resolveBotAddress<T extends BotAddress>(
  bots: readonly T[],
  input: { botId?: string; name?: string },
): T | undefined {
  const botId = input.botId?.trim();
  if (botId) return bots.find((bot) => bot.id === botId);
  const name = input.name?.trim();
  if (!name) return undefined;
  const exact = bots.filter((bot) => bot.name === name);
  if (exact.length > 0) return exact.length === 1 ? exact[0] : undefined;
  const lower = name.toLowerCase();
  const matches = bots.filter((bot) => bot.name.toLowerCase() === lower);
  return matches.length === 1 ? matches[0] : undefined;
}
