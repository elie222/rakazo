-- A reply can quote several excerpts, each with an optional comment: the first stays in
-- replyQuote with its comment in replyQuoteComment, and the rest go in extraReplyQuotes.
ALTER TABLE "messages" ADD COLUMN "replyQuoteComment" text;
ALTER TABLE "messages" ADD COLUMN "extraReplyQuotes" jsonb;
