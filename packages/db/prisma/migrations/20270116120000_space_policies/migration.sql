CREATE TABLE "space_policies" (
    "spaceId" TEXT NOT NULL PRIMARY KEY REFERENCES "spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "modelProvider" TEXT,
    "modelId" TEXT,
    "membersCreateBots" BOOLEAN NOT NULL DEFAULT true,
    "restrictTools" BOOLEAN NOT NULL DEFAULT false,
    "allowedTools" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL
);
