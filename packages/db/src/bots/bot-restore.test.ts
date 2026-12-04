import { ClientError } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { restoreArchivedBot } from "./bot-restore.js";

describe("restoreArchivedBot", () => {
  it("refuses with CONFLICT if the bot's computer changed after the caller's read", async () => {
    const botUpdate = vi.fn();
    const tx = {
      $queryRaw: vi.fn(async () => [{ id: "bot-1" }]),
      chatGroupMember: { findMany: vi.fn(async () => []) },
      bot: {
        findFirst: vi.fn(async () => ({ id: "bot-1" })),
        findUnique: vi.fn(async () => ({
          archivedAt: new Date("2026-01-01T00:00:00Z"),
          computer: { id: "computer-new", userId: "user-other" },
        })),
        update: botUpdate,
      },
      chatGroup: { findMany: vi.fn(async () => []) },
    };
    const prisma = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    } as unknown as PrismaClient;

    await expect(
      restoreArchivedBot(
        prisma,
        { userId: "user-1", spaceId: "space-1" },
        {
          id: "bot-1",
          name: "Scout",
          computer: { id: "computer-old", userId: "user-1" },
        },
      ),
    ).rejects.toMatchObject({
      name: ClientError.name,
      kind: "CONFLICT",
      message: "This bot's computer changed. Try again.",
    });
    expect(botUpdate).not.toHaveBeenCalled();
  });
});
