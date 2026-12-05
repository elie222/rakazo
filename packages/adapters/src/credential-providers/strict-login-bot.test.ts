import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext } from "@rakazo/adapter-kit";
import type * as DbModule from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as ComputerLifecycleModule from "../computers/computer-lifecycle.js";
import { EncryptedSecretStore } from "../secrets/secrets.js";
import { LocalAgentHomeStore } from "../storage/home.js";
import { CODE_CAPABLE_TOOLS, strictLoginBotAttested } from "./external-login-use.js";
import { providerDatabase } from "./external-login-use.test-support.js";
import { makeStrictLoginBot, StrictLoginBotError } from "./strict-login-bot.js";

const started = vi.hoisted(() => ({
  calls: 0,
  fail: false,
  at: new Date("2026-11-06T12:00:00.000Z"),
}));
// The runs a login bot's making ends, and the events it tells their chats with.
const ended = vi.hoisted(() => ({ runs: [] as { id: string }[], events: [] as unknown[] }));
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  cancelRunsInTransaction: vi.fn(async (_tx: unknown, runs: { id: string }[]) => {
    ended.runs.push(...runs);
    return runs;
  }),
  appendEventInTransaction: vi.fn(async (_tx: unknown, event: unknown) => {
    ended.events.push(event);
    return { seq: ended.events.length };
  }),
}));

vi.mock("../computers/computer-lifecycle.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ComputerLifecycleModule>()),
  provisionComputer: vi.fn(async () => {
    started.calls += 1;
    if (started.fail) throw new Error("provider capacity");
    return { id: "comp-1", kind: "docker", providerRef: "new-ref" };
  }),
}));

const context: AdapterContext = {
  operationId: "login-bot",
  traceId: "login-bot",
  spaceId: "space-1",
  userId: "user_a",
  signal: new AbortController().signal,
};
const roots: string[] = [];
afterEach(async () => {
  started.calls = 0;
  started.fail = false;
  ended.runs.length = 0;
  ended.events.length = 0;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function setup(computer: Record<string, unknown> = {}) {
  const db = providerDatabase();
  const root = await mkdtemp(path.join(tmpdir(), "strict-login-bot-"));
  roots.push(root);
  const home = new LocalAgentHomeStore(root);
  // Left by earlier runs: code that would run at the next start or inside the page browser.
  const homeDir = home.pathFor("bot-1");
  await mkdir(path.join(homeDir, ".local", "bin"), { recursive: true });
  await writeFile(path.join(homeDir, ".local", "bin", "python3"), "#!/bin/sh\n");
  await writeFile(path.join(homeDir, "planted.pth"), "import os\n");
  const row = {
    id: "comp-1",
    kind: "docker",
    scope: "dedicated",
    homeKey: "bot-1",
    providerRef: "old-ref",
    state: "running",
    homeRevision: "rev-1",
    runningSince: new Date("2026-11-06T09:00:00.000Z"),
    controlHolder: "none",
    controlLeaseId: null,
    controlLeaseExpiresAt: null,
    ...computer,
  };
  const bot = {
    id: "bot-1",
    userId: "user_a",
    spaceId: "space-1",
    archivedAt: null,
    computerId: "comp-1",
    disabledBuiltinTools: ["web_fetch"],
    thread: null,
    computer: row,
  };
  const prisma = db.prisma as unknown as Record<string, Record<string, unknown>>;
  const updates: Record<string, unknown>[] = [];
  prisma.bot = {
    findFirst: vi.fn(async () => (db.state.bot ? { ...bot, ...db.state.bot } : bot)),
    update: vi.fn(async ({ data }: { data: { disabledBuiltinTools: string[] } }) => {
      bot.disabledBuiltinTools = data.disabledBuiltinTools;
    }),
    updateMany: vi.fn(async () => ({ count: 1 })),
  };
  prisma.run = { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) };
  prisma.computer = {
    update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      updates.push(data);
      Object.assign(row, data);
    }),
    findUniqueOrThrow: vi.fn(async () => {
      // The start this action makes.
      Object.assign(row, { homeRevision: "empty", runningSince: started.at });
      return row;
    }),
  };
  prisma.computerExecutionLease = { updateMany: vi.fn(async () => ({ count: 0 })) };
  prisma.computerRun = { updateMany: vi.fn(async () => ({ count: 1 })) };
  (prisma as Record<string, unknown>).$queryRaw = vi.fn(async () => []);
  const sandbox = {
    destroy: vi.fn(async () => undefined),
    releaseScreen: vi.fn(async () => undefined),
  };
  const deps = {
    prisma: db.prisma,
    secretStore: new EncryptedSecretStore("test-only-encryption-key"),
    sandbox,
    home,
    jobs: { enqueue: vi.fn(async () => undefined), cancel: vi.fn(async () => undefined) },
    events: { notify: vi.fn() },
    dataDir: root,
  };
  return { db, deps, bot, row, homeDir, updates, sandbox };
}

describe("making a bot a strict login bot", () => {
  it("turns off code tools, deletes the home while the computer is down, starts it and records it", async () => {
    const w = await setup();
    const make = () =>
      makeStrictLoginBot(
        w.deps as never,
        { userId: "user_a", spaceId: "space-1" },
        "bot-1",
        context,
      );
    await make();
    expect(w.bot.disabledBuiltinTools).toEqual(
      [...new Set(["web_fetch", ...CODE_CAPABLE_TOOLS])].sort(),
    );
    expect(w.sandbox.destroy).toHaveBeenCalledOnce();
    expect(w.updates[0]).toMatchObject({
      state: "stopped",
      providerRef: null,
      homeStorageId: null,
      homeRevision: "empty",
    });
    // Neither planted file survives, nor anything else of the old home.
    await expect(readdir(w.homeDir)).rejects.toThrow();
    expect(started.calls).toBe(1);
    w.db.state.bot = {
      id: "bot-1",
      userId: "user_a",
      spaceId: "space-1",
      computerId: "comp-1",
      disabledBuiltinTools: w.bot.disabledBuiltinTools,
      archivedAt: null,
      computer: { ...w.row } as never,
    };
    const check = () =>
      strictLoginBotAttested(w.deps as never, {
        botId: "bot-1",
        userId: "user_a",
        spaceId: "space-1",
      });
    expect(await check()).toBe(true);
    // Sleep and wake keep it: the home saved at the stop is newer than the attestation.
    Object.assign(w.db.state.bot.computer!, {
      runningSince: new Date("2026-11-06T13:00:00.000Z"),
      homeRevision: "rev-after",
      homeRevisionAt: new Date(Date.now() + 1000),
    });
    expect(await check()).toBe(true);
    // The home from before, brought back, does not.
    Object.assign(w.db.state.bot.computer!, {
      homeRevision: "rev-1",
      homeRevisionAt: new Date("2026-11-06T09:00:00.000Z"),
    });
    expect(await check()).toBe(false);
  });

  it("ends the bot's runs waiting on its person, leaves a new bot's intro question, and goes ahead", async () => {
    const w = await setup();
    const runs = [
      { id: "intro", trigger: "created", status: "waiting_input", threadId: "thread-1" },
      { id: "question", trigger: "user", status: "waiting_input", threadId: "thread-1" },
      { id: "group-card", trigger: "user", status: "waiting_input", threadId: "thread-2" },
    ];
    const pick = ({ where }: { where: { status: { in: string[] }; trigger?: { not: string } } }) =>
      runs.filter(
        (run) => where.status.in.includes(run.status) && run.trigger !== where.trigger?.not,
      );
    const table = (w.deps.prisma as unknown as { run: Record<string, unknown> }).run;
    table.findFirst = async (query: Parameters<typeof pick>[0]) => pick(query)[0] ?? null;
    table.findMany = async (query: Parameters<typeof pick>[0]) => pick(query);
    await expect(
      makeStrictLoginBot(
        w.deps as never,
        { userId: "user_a", spaceId: "space-1" },
        "bot-1",
        context,
      ),
    ).resolves.toMatchObject({ at: expect.any(String) });
    expect(ended.runs.map((run) => run.id)).toEqual(["question", "group-card"]);
    expect(ended.events).toEqual([
      expect.objectContaining({ type: "run.cancelled", runId: "question", threadId: "thread-1" }),
      expect.objectContaining({ type: "run.cancelled", runId: "group-card", threadId: "thread-2" }),
    ]);
    expect(w.deps.events.notify).toHaveBeenCalledWith("thread-2", 2);
  });

  it("refuses work in progress, naming the chat to stop it in", async () => {
    const refusal = async (thread: unknown) => {
      const w = await setup();
      (w.deps.prisma as unknown as { run: { findFirst: unknown } }).run.findFirst = async () => ({
        thread,
      });
      return makeStrictLoginBot(
        w.deps as never,
        { userId: "user_a", spaceId: "space-1" },
        "bot-1",
        context,
      ).catch((error: Error) => error.message);
    };
    expect(await refusal({ botId: "bot-1", group: null })).toBe(
      "The bot is still working in its chat. Stop it from that chat's menu, then try again. Anything it is only waiting on you for ends on its own when you make it a login bot.",
    );
    expect(await refusal({ botId: null, group: { name: "Crew" } })).toMatch(
      /^The bot is still working in the group chat “Crew”\. /,
    );
    expect(ended.runs).toEqual([]);
  });

  it("keeps an earlier attestation when it refuses a busy bot", async () => {
    const w = await setup();
    const make = () =>
      makeStrictLoginBot(
        w.deps as never,
        { userId: "user_a", spaceId: "space-1" },
        "bot-1",
        context,
      );
    await make();
    (w.deps.prisma as unknown as { run: { findFirst: unknown } }).run.findFirst = async () => ({
      thread: null,
    });
    await expect(make()).rejects.toThrow("The bot is still working on a task of its own.");
    expect(
      w.db.secretRows().filter((row) => row.kind.startsWith("strict-login-bot:")),
    ).toHaveLength(1);
  });

  it("refuses when the bot moved to another computer since it was read, leaving the home", async () => {
    const w = await setup();
    const bots = (w.deps.prisma as unknown as { bot: { updateMany: ReturnType<typeof vi.fn> } })
      .bot;
    bots.updateMany.mockImplementation(async ({ where }: { where: { computerId?: string } }) => ({
      count: where.computerId === "comp-1" ? 0 : 1,
    }));
    await expect(
      makeStrictLoginBot(
        w.deps as never,
        { userId: "user_a", spaceId: "space-1" },
        "bot-1",
        context,
      ),
    ).rejects.toThrow("The computer is busy.");
    expect(w.sandbox.destroy).not.toHaveBeenCalled();
    expect(await readdir(w.homeDir)).toContain("planted.pth");
  });

  it("refuses a Team computer, a desktop, a busy bot or a shared Space, leaving the home", async () => {
    for (const [computer, before] of [
      [{ scope: "team" }, undefined],
      [{ kind: "desktop" }, undefined],
      [{ kind: "e2b" }, undefined],
      [
        {},
        (w: Awaited<ReturnType<typeof setup>>) => {
          (w.deps.prisma as unknown as { run: { findFirst: unknown } }).run.findFirst =
            async () => ({
              thread: null,
            });
        },
      ],
      [
        {},
        (w: Awaited<ReturnType<typeof setup>>) => {
          w.db.state.members = 2;
        },
      ],
    ] as const) {
      const w = await setup(computer);
      before?.(w);
      await expect(
        makeStrictLoginBot(
          w.deps as never,
          { userId: "user_a", spaceId: "space-1" },
          "bot-1",
          context,
        ),
      ).rejects.toBeInstanceOf(StrictLoginBotError);
      expect(w.sandbox.destroy).not.toHaveBeenCalled();
      expect(await readdir(w.homeDir)).toContain("planted.pth");
    }
  });
});

it("says clearly when the computer can't start after its home was deleted, and attests nothing", async () => {
  const w = await setup();
  started.fail = true;
  const made = makeStrictLoginBot(
    w.deps as never,
    { userId: "user_a", spaceId: "space-1" },
    "bot-1",
    context,
  );
  await expect(made).rejects.toBeInstanceOf(StrictLoginBotError);
  await expect(made).rejects.toThrow("could not start");
  expect(w.db.secretRows().filter((row) => row.kind.startsWith("strict-login-bot:"))).toEqual([]);
  expect(w.bot.disabledBuiltinTools).toContain("shell");
});
