ALTER TABLE "computers" ADD COLUMN "ownConnection" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "computer_runs" ADD COLUMN "ownConnection" BOOLEAN NOT NULL DEFAULT false;
