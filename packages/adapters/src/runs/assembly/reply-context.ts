import type { MessageBlock, ReplyQuote, ToolHistory } from "@rakazo/contracts";
import { ToolHistorySchema, truncateReplyQuote } from "@rakazo/contracts";
import type { AgentHistorySegment } from "@rakazo/core";
import {
  blocksToAgentHistorySegments,
  blocksToAgentHistoryText,
  blocksWithoutQuoteComments,
  messageReaction,
  withToolHistory,
} from "@rakazo/core";
import { isPageCardMessage } from "@rakazo/core/message-quote";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks, storedReplyQuotes } from "@rakazo/db";
import { replyTargetNote } from "../../runtime/context/history-replay.prompt.js";

type QuotedMessage = {
  id: string;
  threadId: string;
  role: string;
  botId?: string | null;
  blocks: unknown;
};
type ReplyMessage = QuotedMessage & {
  replyToMessageId?: string | null;
  replyQuote?: string | null;
  replyQuotes?: unknown;
  replyTo?: QuotedMessage | null;
};

function messageBlocks(message: QuotedMessage): MessageBlock[] {
  return storedMessageBlocks(message);
}

/** The note on what a reply points at, and the quotes whose comments it carries. */
function replyContext(
  source: ReplyMessage,
  threadId: string,
): { note: string; quotes: ReplyQuote[] } | undefined {
  const target = source.replyTo?.threadId === threadId ? source.replyTo : undefined;
  const emoji = messageReaction({ ...source, blocks: messageBlocks(source) });
  // A deleted first source leaves its stored quotes, so the other passages still reach the bot.
  const stored = emoji ? [] : storedReplyQuotes(source);
  if (!target && !stored.length) return undefined;
  // A selected-text excerpt narrows the reply to just that span; reactions stay
  // on the whole-message path because a reaction always targets the message.
  // A page card is always read whole, so the bot gets the page's id, not just its title.
  const wholePage = target ? isPageCardMessage(messageBlocks(target)) : false;
  const excerpt =
    !emoji && !wholePage && typeof source.replyQuote === "string" && source.replyQuote.trim()
      ? source.replyQuote.trim()
      : target
        ? undefined
        : stored[0]?.quote;
  const [first, ...more] = excerpt ? stored : [];
  const targetPayload = excerpt
    ? {
        quotedText: truncateReplyQuote(excerpt),
        ...(first?.comment ? { comment: first.comment } : {}),
        ...(more.length
          ? {
              alsoQuoted: more.map((quote) => ({
                messageId: quote.messageId,
                quotedText: truncateReplyQuote(quote.quote),
                ...(quote.comment ? { comment: quote.comment } : {}),
              })),
            }
          : {}),
      }
    : (() => {
        const content = target ? blocksToAgentHistoryText(messageBlocks(target)) : "";
        return {
          content: content.slice(0, 20_000),
          ...(content.length > 20_000 ? { truncated: true } : {}),
        };
      })();
  const quote = JSON.stringify({
    messageId: target?.id ?? first?.messageId,
    role: target?.role,
    botId: target?.botId ?? undefined,
    ...targetPayload,
  })
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
  const quotes = first ? [first, ...more] : [];
  return {
    note: replyTargetNote(
      emoji,
      quote,
      quotes.some((item) => item.comment),
    ),
    quotes,
  };
}

/** A reply's own blocks: its quotes' comments reach the bot beside each quote instead. */
function ownBlocks(message: ReplyMessage, quotes: ReplyQuote[] | undefined): MessageBlock[] {
  return blocksWithoutQuoteComments(messageBlocks(message), quotes);
}

export function messageToAgentHistoryText(message: ReplyMessage): string {
  const context = replyContext(message, message.threadId);
  return [context?.note, blocksToAgentHistoryText(ownBlocks(message, context?.quotes))]
    .filter(Boolean)
    .join("\n\n");
}

type RunMessage = { runId?: string | null; toolHistory?: string | null };

/** Derive all replay fields from the same quote lookup and validated tool history. */
export function messageReplay(
  message: ReplyMessage & RunMessage,
  messages: readonly RunMessage[] = [],
): {
  text: string;
  transcript: string | undefined;
  segments: AgentHistorySegment[] | undefined;
} {
  const context = replyContext(message, message.threadId);
  const blocks = ownBlocks(message, context?.quotes);
  const history = parsedToolHistory(message.toolHistory);
  const segments = blocks.some((block) => block.kind === "steps")
    ? blocksToAgentHistorySegments(withToolHistory(blocks, history))
    : [];
  // Later replies copy a money card's text, so it is left out when its call, kept on the run's
  // answer, is replayed with the same figures.
  const spoken = blocks.filter(
    (block) =>
      block.kind !== "money" ||
      !messages.some(
        ({ runId, toolHistory }) =>
          runId &&
          runId === message.runId &&
          parsedToolHistory(toolHistory)?.steps.some((step) => step?.tool === "show_money"),
      ),
  );
  return {
    text: [context?.note, blocksToAgentHistoryText(spoken)].filter(Boolean).join("\n\n"),
    transcript: history?.transcript,
    segments: segments.some((segment) => "steps" in segment)
      ? context
        ? [{ text: context.note }, ...segments]
        : segments
      : undefined,
  };
}

/** A message's stored tool history, or none when it has none or it cannot be read. */
function parsedToolHistory(stored: string | null | undefined): ToolHistory | undefined {
  if (!stored) return undefined;
  try {
    const parsed = ToolHistorySchema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Reuse the history projection when it includes this source and its target. */
export async function loadReplyContext(
  prisma: PrismaClient,
  threadId: string,
  sourceMessageId: string | null | undefined,
  history?: readonly ReplyMessage[],
): Promise<{ note: string; quotes: ReplyQuote[] } | undefined> {
  if (!sourceMessageId) return undefined;
  const loaded = history?.find((row) => row.id === sourceMessageId && row.threadId === threadId);
  if (
    loaded &&
    loaded.replyTo !== undefined &&
    loaded.replyQuotes !== undefined &&
    loaded.replyQuote !== undefined
  )
    return replyContext(loaded, threadId);
  const selection = { id: true, threadId: true, role: true, botId: true, blocks: true } as const;
  const source = await prisma.message.findFirst({
    where: { id: sourceMessageId, threadId },
    select: {
      ...selection,
      replyToMessageId: true,
      replyQuote: true,
      replyQuotes: true,
      replyTo: { select: selection },
    },
  });
  return source ? replyContext(source, threadId) : undefined;
}
