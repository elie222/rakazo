import { once } from "node:events";
import type { HomeExportOptions } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { BotExportTooLargeError, ExportBudget, exportBotManifest } from "./bot-export.js";

describe("a bot's export within a budget", () => {
  it("stops the bot's workspace read once its memory is too large, and waits for it", async () => {
    let workspaceStopped = false;
    const prisma = {
      memoryDocument: {
        findMany: vi.fn(async () => [{ path: "journal.md", content: "x".repeat(2_000) }]),
      },
      routine: { findMany: vi.fn(async () => []) },
      $queryRaw: vi.fn(async () => []),
      message: { findMany: vi.fn(async () => []) },
      user: { findMany: vi.fn(async () => []) },
    } as unknown as PrismaClient;
    const home = {
      async *exportHome(_homeKey: string, _context: unknown, options?: HomeExportOptions) {
        await once(options!.signal!, "abort");
        workspaceStopped = true;
        yield* [];
      },
    };
    const bot = {
      id: "bot-juniper",
      name: "Juniper",
      description: "",
      instructions: "",
      color: "#22C55E",
      avatarSet: null,
      thread: { id: "thread-juniper" },
      computer: { homeKey: "home-1", scope: "team" },
    } as unknown as Parameters<typeof exportBotManifest>[2];
    const actor = {
      userId: "user-1",
      spaceId: "space-1",
      email: "grower@rakazo.test",
      isDeploymentOwner: false,
    };

    await expect(
      exportBotManifest(
        { prisma, home },
        actor,
        bot,
        new ExportBudget(1_000, new AbortController().signal),
      ),
    ).rejects.toThrow(BotExportTooLargeError);
    expect(workspaceStopped).toBe(true);
  });
});
