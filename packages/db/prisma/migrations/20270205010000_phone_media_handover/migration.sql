SET LOCAL lock_timeout = '5s';
ALTER TABLE "phone_calls" ADD COLUMN "handoverUntil" TIMESTAMP(3);
