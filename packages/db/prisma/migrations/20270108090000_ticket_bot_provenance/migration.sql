-- Keep who wrote ticket content after deleting the bot row.
ALTER TABLE "tickets" ADD COLUMN "createdByBotIdSnapshot" TEXT;
ALTER TABLE "ticket_comments" ADD COLUMN "authorBotIdSnapshot" TEXT;
