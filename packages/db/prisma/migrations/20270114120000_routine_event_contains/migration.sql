-- Additive: the previous release never reads this column, and rows it writes take the default.
ALTER TABLE "routines" ADD COLUMN IF NOT EXISTS "eventContains" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
