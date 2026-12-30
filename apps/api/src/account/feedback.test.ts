import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { submitFeedback } from "./feedback.js";

function makePrisma(recentCount = 0) {
  const create = vi.fn(async () => ({ id: "report-1" }));
  const count = vi.fn(async () => recentCount);
  const prisma = { feedbackReport: { count, create } } as unknown as PrismaClient;
  return { prisma, count, create };
}

describe("submitFeedback", () => {
  it("records a report without bot/thread/run context", async () => {
    const { prisma, count, create } = makePrisma(0);
    const now = Date.UTC(2026, 11, 13, 12, 0, 0);

    const result = await submitFeedback(
      prisma,
      { userId: "user-1", spaceId: "space-1" },
      { kind: "bug", description: "Settings popover clipped on mobile" },
      now,
    );

    expect(result).toEqual({ id: "report-1" });
    expect(count).toHaveBeenCalledWith({
      where: { userId: "user-1", createdAt: { gte: new Date(now - 60 * 60 * 1000) } },
    });
    expect(create).toHaveBeenCalledWith({
      data: {
        userId: "user-1",
        spaceId: "space-1",
        kind: "bug",
        description: "Settings popover clipped on mobile",
      },
      select: { id: true },
    });
  });

  it("rejects with 429 ClientError when the hourly limit is reached", async () => {
    const { prisma, create } = makePrisma(5);

    await expect(
      submitFeedback(
        prisma,
        { userId: "user-1", spaceId: "space-1" },
        { kind: "feedback", description: "One more idea" },
      ),
    ).rejects.toThrowError(ClientError);
    expect(create).not.toHaveBeenCalled();
  });
});
