-- Adding columns is safe for the previous release. Sizes stay null until the next save.
ALTER TABLE "computers" ADD COLUMN "homeStorageBytes" BIGINT;
ALTER TABLE "computer_home_versions" ADD COLUMN "bytes" BIGINT;
