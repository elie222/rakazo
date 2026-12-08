-- Additive: the previous release never reads this column, and its default keeps today's delayed receipt.
ALTER TABLE "messaging_installations" ADD COLUMN "instantReceipt" BOOLEAN NOT NULL DEFAULT false;
