-- Nullable and additive: the previous release keeps working without it.
ALTER TABLE "bots"
ADD COLUMN "localComputerMemoryGb" INTEGER,
ADD COLUMN "localComputerCpus" INTEGER;
