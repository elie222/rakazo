-- The passages a reply quotes, each with an optional comment; the first stays in replyQuote too.
ALTER TABLE "messages" ADD COLUMN "replyQuotes" jsonb;
