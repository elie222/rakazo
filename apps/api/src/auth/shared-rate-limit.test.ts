import type { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import {
  allowSharedRate,
  enforceModelProbeRateLimit,
  MODEL_PROBE_RATE_LIMIT,
} from "./shared-rate-limit.js";

describe("shared Postgres rate limit", () => {
  it("allows requests within the window cap and rejects once exceeded", async () => {
    let count = 0;
    const prisma = {
      $queryRaw: vi.fn(async () => [{ count: ++count }]),
    } as unknown as PrismaClient;

    expect(await allowSharedRate(prisma, "test:key", 2, 60_000)).toBe(true);
    expect(await allowSharedRate(prisma, "test:key", 2, 60_000)).toBe(true);
    expect(await allowSharedRate(prisma, "test:key", 2, 60_000)).toBe(false);
  });

  it("throws TOO_MANY_REQUESTS when model probe attempts exceed the shared cap", async () => {
    const prisma = {
      $queryRaw: vi.fn(async () => [{ count: MODEL_PROBE_RATE_LIMIT.maxRequests + 1 }]),
    } as unknown as PrismaClient;

    await expect(
      enforceModelProbeRateLimit(prisma, "user-1", "models/probeOpenAiCompatible"),
    ).rejects.toMatchObject({
      name: "ClientError",
      kind: "TOO_MANY_REQUESTS",
    } satisfies Partial<ClientError>);
  });
});
