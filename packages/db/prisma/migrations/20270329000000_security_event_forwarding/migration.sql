CREATE TABLE "security_event_forwarding" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "lastCreatedAt" TIMESTAMP(3),
    "lastEventId" TEXT,
    "failures" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "security_event_forwarding_pkey" PRIMARY KEY ("id")
);
