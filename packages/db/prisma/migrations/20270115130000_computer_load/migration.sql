CREATE TABLE "computer_loads" (
    "computerId" TEXT NOT NULL,
    "providerRef" TEXT NOT NULL,
    "cpuPercent" INTEGER NOT NULL,
    "memUsedBytes" BIGINT NOT NULL,
    "memTotalBytes" BIGINT NOT NULL,
    "sampledAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "computer_loads_pkey" PRIMARY KEY ("computerId")
);

ALTER TABLE "computer_loads"
ADD CONSTRAINT "computer_loads_computerId_fkey"
FOREIGN KEY ("computerId") REFERENCES "computers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
