-- A pending index build in the same deploy leaves the connection-wide lock timeout unset.
SET LOCAL lock_timeout = '5s';
ALTER TABLE "organization" ADD COLUMN "allowedDomains" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
