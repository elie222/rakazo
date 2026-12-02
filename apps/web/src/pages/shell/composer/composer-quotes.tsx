import type { ThreadMessage } from "@rakazo/contracts";
import type { QuoteCard } from "./quote-cards";

/** An excerpt stacked after the first, with its own optional comment. */
export type StackedQuote = { id: string; message: ThreadMessage; text: string; comment?: string };

/** The armed reply's quotes as strips: the first excerpt, then the stacked ones in order. */
export function composerQuoteCards(
  replyTarget: ThreadMessage | null | undefined,
  replyQuote: string | null | undefined,
  replyQuoteComment: string | null | undefined,
  extraQuotes: ReadonlyArray<StackedQuote> | undefined,
  replyQuoteId?: string | null,
  authorOf?: (message: ThreadMessage) => string | undefined,
): QuoteCard[] {
  if (!replyTarget || !replyQuote) return [];
  const card = (id: string, message: ThreadMessage, excerpt: string, comment?: string | null) => {
    const author = authorOf?.(message);
    return { id, excerpt, ...(author ? { author } : {}), ...(comment ? { comment } : {}) };
  };
  return [
    card(replyQuoteId || replyTarget.id, replyTarget, replyQuote, replyQuoteComment),
    ...(extraQuotes ?? []).map((extra) => card(extra.id, extra.message, extra.text, extra.comment)),
  ];
}

/** The whole stack as one value: adding, dropping, reordering or commenting a quote changes it. */
export function stackedQuotesKey(extraQuotes: ReadonlyArray<StackedQuote> | undefined): string {
  return JSON.stringify(
    (extraQuotes ?? []).map((extra) => [extra.message.id, extra.text, extra.comment ?? null]),
  );
}
