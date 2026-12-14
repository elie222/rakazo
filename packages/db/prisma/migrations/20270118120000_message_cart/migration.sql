-- The pending index build leaves the deploy's connection-wide lock timeout unset.
SET LOCAL lock_timeout = '5s';
ALTER TABLE "messages" ADD COLUMN "cartItems" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[];
ALTER TABLE "messages" ADD COLUMN "cartedAt" TIMESTAMP(3);
