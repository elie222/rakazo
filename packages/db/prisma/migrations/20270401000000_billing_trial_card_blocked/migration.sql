-- Records when an unpaid trial was cancelled because its card matched the blocked-trial policy.
ALTER TABLE "billing_accounts" ADD COLUMN "trialCardBlocked" BOOLEAN NOT NULL DEFAULT false;
