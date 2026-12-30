import type { MessageBlock, ReplyQuote, ReplyQuoteInput } from "@rakazo/contracts";
import { ClientError, replyTextWithComments, visibleTranscriptBlock } from "@rakazo/core";
import { deriveMessageQuote } from "@rakazo/core/message-quote";
import type { Prisma } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

/**
 * The passages a send quotes, each checked against its message in this thread, and the text the
 * reply saves. A passage that is not real text of its message is left out so the reply still
 * sends; its comment stays in the text, after the comments of the quotes that were kept.
 */
export async function pickReplyQuotes(
  tx: Prisma.TransactionClient,
  threadId: string,
  requested: readonly ReplyQuoteInput[],
  text: string | undefined,
  hasAttachments: boolean,
) {
  const rows = await tx.message.findMany({
    where: {
      id: { in: [...new Set(requested.map((quote) => quote.messageId))] },
      threadId,
      externalChat: false,
    },
    select: { id: true, role: true, blocks: true },
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const quotes: ReplyQuote[] = [];
  const dropped: Array<string | undefined> = [];
  for (const { messageId, text: hint, comment } of requested) {
    const row = byId.get(messageId);
    const quote = row ? verifiedQuote(storedMessageBlocks(row), row.role, hint) : undefined;
    if (quote) quotes.push({ messageId, quote, ...(comment ? { comment } : {}) });
    else dropped.push(comment);
  }
  const ownText = replyTextWithComments(dropped, text);
  if (!quotes.length && !ownText && !hasAttachments) {
    throw new ClientError("BAD_REQUEST", "The quoted passages are no longer in their messages.");
  }
  return {
    quotes,
    /** What the bot reads as the person's words: the kept quotes' comments reach it beside them. */
    ownText,
    text: replyTextWithComments(
      quotes.map((quote) => quote.comment),
      ownText,
    ),
  };
}

/** The passage as its message holds it, or none when it is not real text of that message. */
export function verifiedQuote(blocks: MessageBlock[], role: string, hint: string) {
  try {
    return deriveMessageQuote(
      blocks.map(visibleTranscriptBlock),
      hint,
      role === "user" ? "plain-text" : "markdown",
    );
  } catch (error) {
    getLogger().error("thread send quote derivation", error);
    return undefined;
  }
}
