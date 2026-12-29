import type { HomeExportOptions } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { AGENT_IMPORT_MAX_FILES, GROK_BOT_EXPORT_MAX_LENGTH } from "@rakazo/contracts";
import { readRakazoBotExport } from "@rakazo/core";
import { illustratedAvatar } from "@rakazo/core/illustrated-avatar";
import type { PrismaClient } from "@rakazo/db";
import { unzipSync } from "fflate";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { handleHttpError } from "../rpc-errors.js";
import { exportBotManifest, mountBotsExportRoute } from "./bot-export.js";

const actor: Actor = {
  userId: "user-1",
  spaceId: "space-1",
  email: "grower@rakazo.test",
  isDeploymentOwner: false,
};

const juniper = {
  id: "bot-juniper",
  name: "Juniper",
  description: "",
  instructions: "",
  color: "#22C55E",
  avatarSet: "graphic",
  thread: { id: "thread-juniper" },
  computer: { homeKey: "home-1", scope: "team" },
};

/** A database holding one bot. */
function botDb(overrides: { memory?: () => Promise<{ path: string; content: string }[]> } = {}) {
  return {
    $queryRaw: vi.fn(async (sql: TemplateStringsArray) =>
      sql.join("").includes("memory_documents") && overrides.memory
        ? [{ id: "doc", bytes: 1 }]
        : [],
    ),
    bot: { findFirst: vi.fn(async () => juniper) },
    memoryDocument: { findMany: vi.fn(overrides.memory ?? (async () => [])) },
    routine: { findMany: vi.fn(async () => []) },
    message: { findMany: vi.fn(async () => []) },
    space: { findUnique: vi.fn(async () => ({ pausedAt: null, deletingAt: null })) },
    spaceMember: { findFirst: vi.fn(async () => ({ spaceId: actor.spaceId })) },
    user: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => ({ id: actor.userId, email: actor.email })),
    },
  };
}

/** Workspace files as the home store reads them, skipping each over its limit unread. */
function homeOf(files: { path: string; content: string }[] = []) {
  return {
    async *exportHome(_homeKey: string, _context: unknown, options?: HomeExportOptions) {
      for (const file of files) {
        const content = new TextEncoder().encode(file.content);
        if (content.length > (options?.maxFileBytes ?? Infinity)) {
          options?.onOversizedFile?.(content.length);
          continue;
        }
        yield { path: file.path, content };
      }
    },
  };
}

function exportApp(prisma: ReturnType<typeof botDb>, home = homeOf()) {
  const app = new Hono();
  // One-time links, each spent by the first download that consumes it.
  const tokens = new Map<string, string>();
  const issue = async (value: string) => {
    const token = `token-${tokens.size + 1}-${Math.random()}`;
    tokens.set(token, value);
    return token;
  };
  const grant = () =>
    issue(JSON.stringify({ userId: actor.userId, spaceId: actor.spaceId, botIds: [juniper.id] }));
  mountBotsExportRoute(app, {
    prisma: prisma as unknown as PrismaClient,
    home,
    auth: {
      issueBotsExportToken: vi.fn(issue),
      consumeBotsExportToken: vi.fn(async (token: string) => {
        const value = tokens.get(token) ?? null;
        tokens.delete(token);
        return value;
      }),
    },
    sessionActor: async () => actor,
  });
  app.onError(handleHttpError);
  const check = () =>
    app.request("/api/bots/export", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botIds: [juniper.id] }),
    });
  const download = async (token?: string) =>
    app.request(`/api/bots/export?token=${token ?? (await grant())}`);
  return { check, download, grant };
}

describe("exporting several bots", () => {
  it("fails the request on an unexpected read failure rather than naming the bot", async () => {
    const prisma = botDb({
      memory: async () => {
        throw new Error("Memory index is corrupt");
      },
    });
    const { check } = exportApp(prisma);

    const response = await check();

    expect(response.status).toBe(500);
  });

  it.each(["count", "size"])(
    "stops before the workspace when memory exceeds the import %s",
    async (limit) => {
      const memory =
        limit === "count"
          ? Array.from({ length: AGENT_IMPORT_MAX_FILES + 1 }, (_, i) => ({
              path: `note-${i}.md`,
              content: "ok",
            }))
          : [{ path: "notes.md", content: "x".repeat(GROK_BOT_EXPORT_MAX_LENGTH) }];
      const prisma = botDb({ memory: async () => memory });
      const home = homeOf();
      const read = vi.spyOn(home, "exportHome");
      await expect(
        exportBotManifest(
          { prisma: prisma as unknown as PrismaClient, home },
          actor,
          juniper as Parameters<typeof exportBotManifest>[2],
        ),
      ).rejects.toThrow("Too large to export");
      expect(read).not.toHaveBeenCalled();
      expect(prisma.message.findMany).not.toHaveBeenCalled();
      if (limit === "count") expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects a single download when only the complete formatted manifest crosses the limit", async () => {
    const deps = { prisma: botDb() as unknown as PrismaClient, home: homeOf() };
    const bot = juniper as Parameters<typeof exportBotManifest>[2];
    const manifest = await exportBotManifest(deps, actor, bot);
    const maxBytes = Buffer.byteLength(JSON.stringify(manifest));
    await expect(exportBotManifest(deps, actor, bot, { maxBytes })).rejects.toThrow(
      "Too large to export",
    );
  });

  it("keeps a routine's end date in the file an import reads", async () => {
    const prisma = botDb();
    prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "routine", bytes: 1 }]);
    const routine = {
      name: "Watering",
      prompt: "Plan the watering.",
      crons: ["0 7 * * *"],
      timezone: "Europe/Lisbon",
    };
    const endsAt = new Date("2030-09-30T22:59:59.999Z");
    prisma.routine.findMany.mockResolvedValueOnce([{ ...routine, endsAt }] as never);
    const manifest = await exportBotManifest(
      { prisma: prisma as unknown as PrismaClient, home: homeOf() },
      actor,
      juniper as Parameters<typeof exportBotManifest>[2],
    );
    expect(readRakazoBotExport(JSON.stringify(manifest)).routines).toEqual([
      { ...routine, endsAt: "2030-09-30T22:59:59.999Z" },
    ]);
  });

  it("does not open the workspace when the last routine read is cancelled", async () => {
    const controller = new AbortController();
    const prisma = botDb();
    prisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "routine", bytes: 1 }]);
    prisma.routine.findMany.mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });
    const home = homeOf();
    const read = vi.spyOn(home, "exportHome");
    await expect(
      exportBotManifest(
        { prisma: prisma as unknown as PrismaClient, home },
        actor,
        juniper as Parameters<typeof exportBotManifest>[2],
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(read).not.toHaveBeenCalled();
  });

  it("names a bot too large to export", async () => {
    const prisma = botDb({
      memory: async () => [{ path: "beds.md", content: "x".repeat(17 * 1024 * 1024) }],
    });
    const { check } = exportApp(prisma);

    const response = await check();

    expect([response.status, await response.json()]).toEqual([
      422,
      { error: "Too large to export", code: "not_exported", tooLarge: ["Juniper"] },
    ]);
  });

  it("stops before reading history when individually small files exceed the budget together", async () => {
    const prisma = botDb();
    const home = homeOf(["one", "two"].map((path) => ({ path, content: "x".repeat(80) })));
    await expect(
      exportBotManifest(
        { prisma: prisma as unknown as PrismaClient, home },
        actor,
        juniper as Parameters<typeof exportBotManifest>[2],
        { maxBytes: 160 },
      ),
    ).rejects.toThrow("Too large to export");
    expect(prisma.message.findMany).not.toHaveBeenCalled();
  });

  it("names a bot whose workspace holds a file too large to export", async () => {
    const home = homeOf([{ path: "seeds.bin", content: "x".repeat(17 * 1024 * 1024) }]);
    const { check } = exportApp(botDb(), home);

    const response = await check();

    expect([response.status, await response.json()]).toMatchObject([
      422,
      { tooLarge: ["Juniper"] },
    ]);
  });

  it("downloads the chosen bots once per link and preserves their automatic outfits", async () => {
    const { download, grant } = exportApp(botDb());
    const link = await grant();

    const first = await download(link);
    expect(first.headers.get("content-type")).toBe("application/zip");
    const files = unzipSync(new Uint8Array(await first.arrayBuffer()));
    const { bot } = readRakazoBotExport(new TextDecoder().decode(Object.values(files)[0]));
    expect(illustratedAvatar(bot.avatarSet, bot.color ?? "", "imported")).toEqual(
      illustratedAvatar(juniper.avatarSet, juniper.color, juniper.id),
    );
    expect((await download(link)).status).toBe(410);
  });
});
