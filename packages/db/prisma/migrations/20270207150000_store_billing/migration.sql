ALTER TABLE "billing_accounts"
  ADD COLUMN "storeAccountId" TEXT,
  ADD COLUMN "storePurchaseToken" TEXT,
  ADD COLUMN "storeCheckoutUntil" TIMESTAMP(3);

CREATE UNIQUE INDEX "billing_accounts_storeAccountId_key" ON "billing_accounts"("storeAccountId");
CREATE UNIQUE INDEX "billing_accounts_storePurchaseToken_key" ON "billing_accounts"("storePurchaseToken");
