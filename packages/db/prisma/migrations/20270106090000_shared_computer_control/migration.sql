-- Side panel lab: a person can hold a computer's screen in shared mode, where the bot waits only
-- while they used it in the last few seconds.
ALTER TABLE "computers" ADD COLUMN "controlMode" TEXT NOT NULL DEFAULT 'exclusive';
ALTER TABLE "computers" ADD COLUMN "controlActiveUntil" TIMESTAMP(3);
