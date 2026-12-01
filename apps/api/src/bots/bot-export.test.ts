import { once } from "node:events";
import type { HomeExportOptions } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BotExportTooLargeError,
  ExportBudget,
  exportBotManifest,
  mountBotsExportRoute,
} from "./bot-export.js";

vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/db")>()),
  accountDeactivated: vi.fn(async () => false),
  requireMembership: vi.fn(async (_prisma: unknown, user: { id: string }, spaceId: string) => ({
    userId: user.id,
    spaceId,
    email: "grower@rakazo.test",
    isDeploymentOwner: false,
  })),
}));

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
  avatarSet: null,
  thread: { id: "thread-juniper" },
  computer: { homeKey: "home-1", scope: "team" },
} as unknown as Parameters<typeof exportBotManifest>[2];

/** A database holding one bot; `sql` answers each raw query by its text. */
function botDb(
  overrides: {
    memory?: () => Promise<{ path: string; content: string }[]>;
    routines?: () => Promise<unknown[]>;
    sql?: (text: string) => unknown[];
  } = {},
) {
  return {
    bot: { findFirst: vi.fn(async () => juniper) },
    memoryDocument: { findMany: vi.fn(overrides.memory ?? (async () => [])) },
    routine: { findMany: vi.fn(overrides.routines ?? (async () => [])) },
    $queryRaw: vi.fn(
      async (strings: TemplateStringsArray) => overrides.sql?.(strings.join("?")) ?? [],
    ),
    message: { findMany: vi.fn(async () => []) },
    user: {
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async () => ({ id: actor.userId, email: actor.email })),
    },
  };
}

/** Workspace files as the home store reads them. */
function homeOf(files: { path: string; content: string }[] = []) {
  return {
    async *exportHome() {
      for (const file of files)
        yield { path: file.path, content: new TextEncoder().encode(file.content) };
    },
  };
}

function exportApp(prisma: ReturnType<typeof botDb>, home = homeOf()) {
  const app = new Hono();
  mountBotsExportRoute(app, {
    prisma: prisma as unknown as PrismaClient,
    home,
    auth: {
      issueBotsExportToken: vi.fn(async () => "token-1"),
      consumeBotsExportToken: vi.fn(async () =>
        JSON.stringify({ userId: actor.userId, spaceId: actor.spaceId, botIds: [juniper.id] }),
      ),
    },
    sessionActor: async () => actor,
  });
  const check = () =>
    app.request("/api/bots/export", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botIds: [juniper.id] }),
    });
  const download = () => app.request("/api/bots/export?token=token-1");
  return { check, download };
}

afterEach(() => {
  vi.useRealTimers();
});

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
    await expect(
      exportBotManifest(
        { prisma, home },
        actor,
        juniper,
        new ExportBudget(1_000, new AbortController().signal),
      ),
    ).rejects.toThrow(BotExportTooLargeError);
    expect(workspaceStopped).toBe(true);
  });

  it("charges memory and workspace text by its UTF-8 size", async () => {
    const budget = () => new ExportBudget(1_000, new AbortController().signal);
    const exported = (memory: string, file: string) =>
      exportBotManifest(
        {
          prisma: botDb({ memory: async () => [{ path: "beds.md", content: memory }] }) as never,
          home: homeOf([{ path: "seeds.txt", content: file }]),
        },
        actor,
        juniper,
        budget(),
      );

    // 300 characters of 3 bytes and 100 of 4 fit; 400 of 3 bytes or 300 of 4 do not.
    await expect(exported("畑".repeat(300), "")).resolves.toMatchObject({
      memory: [{ content: "畑".repeat(300) }],
    });
    await expect(exported("", "🌱".repeat(200))).resolves.toMatchObject({
      files: [{ content: "🌱".repeat(200) }],
    });
    await expect(exported("畑".repeat(400), "")).rejects.toThrow(BotExportTooLargeError);
    await expect(exported("", "🌱".repeat(300))).rejects.toThrow(BotExportTooLargeError);
  });

  it("refuses routines that could not fit before reading any", async () => {
    const prisma = botDb({
      sql: (text) => (text.includes("FROM routines") ? [{ bytes: 5_000 }] : []),
      routines: async () => [],
    });

    await expect(
      exportBotManifest(
        { prisma: prisma as never, home: homeOf() },
        actor,
        juniper,
        new ExportBudget(1_000, new AbortController().signal),
      ),
    ).rejects.toThrow(BotExportTooLargeError);
    expect(prisma.routine.findMany).not.toHaveBeenCalled();
  });

  it("charges the routines it exports", async () => {
    const routine = {
      name: "Water",
      prompt: "Water bed 3. ".repeat(100),
      crons: [],
      timezone: "UTC",
    };
    const prisma = botDb({ routines: async () => [routine] });
    const exported = (bytes: number) =>
      exportBotManifest(
        { prisma: prisma as never, home: homeOf() },
        actor,
        juniper,
        new ExportBudget(bytes, new AbortController().signal),
      );

    await expect(exported(1_000)).rejects.toThrow(BotExportTooLargeError);
    await expect(exported(2_000)).resolves.toMatchObject({ routines: [routine] });
  });
});

describe("exporting several bots", () => {
  it("fails the request on an unexpected read failure rather than naming the bot", async () => {
    const prisma = botDb({
      memory: async () => {
        throw new Error("Connection terminated unexpectedly");
      },
    });
    const { check } = exportApp(prisma);

    const response = await check();

    expect(response.status).toBe(500);
  });

  it("names a bot too large to export", async () => {
    const prisma = botDb({
      memory: async () => [{ path: "beds.md", content: "x".repeat(17 * 1024 * 1024) }],
    });
    const { check } = exportApp(prisma);

    const response = await check();

    expect([response.status, await response.json()]).toEqual([
      422,
      { error: "Not exported", tooLarge: ["Juniper"] },
    ]);
  });

  it("runs one check at a time for a member, and frees it once done", async () => {
    const memory = deferred<{ path: string; content: string }[]>();
    const prisma = botDb();
    prisma.memoryDocument.findMany.mockImplementationOnce(() => memory.promise);
    const { check } = exportApp(prisma);

    const first = check();
    await vi.waitFor(() => expect(prisma.memoryDocument.findMany).toHaveBeenCalled());
    expect((await check()).status).toBe(429);
    memory.resolve([]);
    expect((await first).status).toBe(200);
    expect((await check()).status).toBe(200);
  });

  it("frees the slot after a failed check", async () => {
    const prisma = botDb();
    prisma.memoryDocument.findMany.mockRejectedValueOnce(new Error("Connection terminated"));
    const { check } = exportApp(prisma);

    expect((await check()).status).toBe(500);
    expect((await check()).status).toBe(200);
  });

  it("holds the slot while a download streams, and frees it once read or cancelled", async () => {
    const prisma = botDb();
    const { check, download } = exportApp(prisma);

    const read = await download();
    expect(read.headers.get("content-type")).toBe("application/zip");
    expect((await check()).status).toBe(429);
    expect((await download()).status).toBe(429);
    await read.arrayBuffer();
    expect((await check()).status).toBe(200);

    const cancelled = await download();
    expect((await check()).status).toBe(429);
    await cancelled.body!.cancel();
    expect((await check()).status).toBe(200);
  });

  it("frees the slot of a download never read once it has held it too long", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const prisma = botDb();
    const { check, download } = exportApp(prisma);

    const unread = await download();
    expect(unread.status).toBe(200);
    expect((await check()).status).toBe(429);
    vi.advanceTimersByTime(10 * 60_000);
    expect((await check()).status).toBe(200);
  });
});
