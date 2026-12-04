import { ClientError } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { restoreArchivedBot } from "./bot-restore.js";

function makeFixture(computers: Array<{ id: string; userId: string } | null>) {
  const lockedUsers: string[] = [];
  const updated: unknown[] = [];
  let attempt = 0;
  const tx = {
    $queryRaw: vi.fn(async (sql: { values?: unknown[] }) => {
      // Capture quota user lock calls (SELECT id FROM "users" ...).
      const values = sql?.values ?? [];
      if (values.length === 1 && typeof values[0] === "string" && values[0].startsWith("user-")) {
        lockedUsers.push(values[0]);
      }
      return [];
    }),
    chatGroupMember: { findMany: vi.fn(async () => []) },
    chatGroup: { findMany: vi.fn(async () => []) },
    computer: { count: vi.fn(async () => 0) },
    bot: {
      findFirst: vi.fn(async () => ({ id: "bot-1" })),
      findUnique: vi.fn(async () => ({
        archivedAt: new Date("2026-12-01T00:00:00Z"),
        computer: computers[Math.min(attempt++, computers.length - 1)] ?? null,
      })),
      update: vi.fn(async (args: unknown) => {
        updated.push(args);
        return {};
      }),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  } as unknown as PrismaClient;
  return { prisma, tx, lockedUsers, updated };
}

describe("restoreArchivedBot", () => {
  it("retries with the current computer owner when the bot's computer changed before the lock", async () => {
    const { prisma, tx, updated } = makeFixture([
      { id: "comp-new", userId: "user-new" },
      { id: "comp-new", userId: "user-new" },
    ]);

    await restoreArchivedBot(
      prisma,
      { userId: "user-1", spaceId: "space-1" },
      { id: "bot-1", name: "Helper", computer: { id: "comp-old", userId: "user-old" } },
    );

    expect(tx.bot.findUnique).toHaveBeenCalledTimes(2);
    expect(updated).toHaveLength(1);
  });

  it("refuses with CONFLICT when the bot's computer keeps changing across retries", async () => {
    const { prisma, tx } = makeFixture([
      { id: "comp-2", userId: "user-2" },
      { id: "comp-3", userId: "user-3" },
    ]);

    await expect(
      restoreArchivedBot(
        prisma,
        { userId: "user-1", spaceId: "space-1" },
        { id: "bot-1", name: "Helper", computer: { id: "comp-1", userId: "user-1" } },
      ),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof ClientError && error.kind === "CONFLICT",
    );
    expect(tx.bot.update).not.toHaveBeenCalled();
  });
});
