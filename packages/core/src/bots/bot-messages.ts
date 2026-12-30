import type { BotMessageIntent, MessageBlock } from "@rakazo/contracts";
import { noteLastToolStep } from "../messages/events.js";
import { truncatePlainText } from "../messages/markdown-plain.js";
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
 * Parse `BOT_MESSAGE_MAX_HOPS_RESET_MS` (default 0 = never auto-reset).
 * Throws if set to a negative or non-integer value.
 */
export function botMessageHopResetMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.BOT_MESSAGE_MAX_HOPS_RESET_MS?.trim();
  if (!raw) return 0;
  if (!/^\d+$/.test(raw)) {
    throw new Error("BOT_MESSAGE_MAX_HOPS_RESET_MS must be a non-negative integer.");
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("BOT_MESSAGE_MAX_HOPS_RESET_MS must be a non-negative safe integer.");
  }
  return value;
}

/**
 * The hop a delivery gets when the sender was itself woken at `sourceHop`: how deep the
 * bot-started chain is. A person's own message starts a fresh chain at hop 0.
 * When `resetAfterMs > 0` and `elapsedMs >= resetAfterMs`, the chain resets to hop 1.
 */
export function nextBotMessageHop(
  sourceHop: number | undefined,
  options?: { elapsedMs?: number; resetAfterMs?: number },
): number {
  const resetAfterMs = options?.resetAfterMs ?? 0;
  const elapsedMs = options?.elapsedMs;
  if (resetAfterMs > 0 && elapsedMs !== undefined && elapsedMs >= resetAfterMs) {
    return 1;
  }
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
 * Chain depth carried by the message that woke this run — across both bot-to-bot messages and
 * Space event deliveries — or 0 when started by a person, schedule, or external webhook.
 */
export function messageDeliveryHop(blocks: readonly MessageBlock[]): number {
  const botHop = botMessageContext(blocks)?.hop ?? 0;
  const deliveryHop =
    blocks.find(
      (block): block is Extract<MessageBlock, { kind: "delivery" }> => block.kind === "delivery",
    )?.hop ?? 0;
  return Math.max(botHop, deliveryHop);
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
