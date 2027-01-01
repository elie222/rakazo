import { randomUUID } from "node:crypto";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { recordSecurityEvent, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";

export const MODEL_PROBE_RATE_LIMIT = {
  maxRequests: 20,
  windowMs: 10 * 60_000,
} as const;

/** Shared Postgres fixed-window counter across API replicas using the existing rateLimit table. */
export async function allowSharedRate(
  prisma: PrismaClient,
  key: string,
  maxRequests: number,
  windowMs: number,
  reason = "shared rate limit",
): Promise<boolean> {
  if (typeof prisma.$queryRaw !== "function") return true;
  const now = BigInt(Date.now());
  const windowBig = BigInt(windowMs);
  const id = randomUUID();
  return runAsSystem(reason, async () => {
    const [row] = await prisma.$queryRaw<Array<{ count: number }>>`
      INSERT INTO "rateLimit" ("id", "key", "count", "lastRequest")
      VALUES (${id}, ${key}, 1, ${now})
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE
          WHEN (${now} - "rateLimit"."lastRequest") >= ${windowBig} THEN 1
          ELSE "rateLimit"."count" + 1
        END,
        "lastRequest" = CASE
          WHEN (${now} - "rateLimit"."lastRequest") >= ${windowBig} THEN ${now}
          ELSE "rateLimit"."lastRequest"
        END
      RETURNING "count"
    `;
    return (row?.count ?? 0) <= maxRequests;
  });
}

export async function enforceModelProbeRateLimit(
  prisma: PrismaClient,
  userId: string,
  procedure: string,
): Promise<void> {
  const allowed = await allowSharedRate(
    prisma,
    `model-probe:${userId}`,
    MODEL_PROBE_RATE_LIMIT.maxRequests,
    MODEL_PROBE_RATE_LIMIT.windowMs,
    "model endpoint probe rate limit",
  );
  if (allowed) return;
  await bestEffort(
    "record model probe rate limit hit",
    recordSecurityEvent({ type: "rate_limit.hit", userId, metadata: { procedure } }),
  );
  throw new ClientError(
    "TOO_MANY_REQUESTS",
    "Too many model connection attempts. Wait a few minutes and try again.",
  );
}
