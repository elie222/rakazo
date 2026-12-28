import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AdapterContext, AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { listPiCatalog, ScriptedAgentRuntime } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BotIntroHarness } from "../discard-bot-intro.js";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";
import { createModelConnectionFixtureFetch } from "../model-connection-fixture.js";
import { asSystem } from "../system-db.js";

type App = { request: (input: string, init?: RequestInit) => Response | Promise<Response> };

process.env.WAKEUP_DRIVER = "memory";
process.env.SANDBOX_PROVIDER = "fake";
process.env.AGENT_RUNTIME = "scripted";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeWithDatabase = hasDb ? describe : describe.skip;

/** Alice's words in her private chat and memory, which no group run may be given. */
const SECRET = /ORCHID-PRIVATE|locker code/i;

/** What one run was sent, and what each tool it called answered. */
type Seen = { botId?: string; request: string; prompt: string; results: unknown[] };

/**
 * Records everything each run was given. A run whose prompt is addressed `[to:BOT_ID]` to its
 * bot also calls the `tool NAME {args}` lines in it, so another bot in the group stays out.
 */
class RecordingRuntime extends ScriptedAgentRuntime {
  readonly runs = new Map<string, Seen>();
  override describe() {
    const described = super.describe();
    return { ...described, capabilities: { ...described.capabilities, scripted: false } };
  }
  override async *run(
    request: AgentRunRequest,
    context?: Partial<AdapterContext>,
  ): AsyncIterable<AgentRuntimeEvent> {
    const seen: Seen = {
      botId: context?.botId,
      request: JSON.stringify(request),
      prompt: request.prompt,
      results: [],
    };
    this.runs.set(request.runId, seen);
    const addressed = request.prompt.includes(`[to:${context?.botId}]`);
    const calls = addressed ? [...request.prompt.matchAll(/tool (\w+) (\{.*\})/g)] : [];
    for (const [index, [, name, args]] of calls.entries()) {
      seen.results.push(
        await request.executeTool!(name!, JSON.parse(args!), `${request.runId}:${index}`),
      );
    }
    yield { type: "done", text: "Done." };
  }
}

describeWithDatabase("a private bot in a group chat", () => {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const runtime = new RecordingRuntime();
  let handles: Awaited<ReturnType<typeof createApp>>;
  let app: App;
  let dataDir = "";
  let spaceId = "";
  let alice = "";
  let bob = "";
  let scout = "";
  let helper = "";
  let group = "";
  let cookies: { alice: string; bob: string };

  const db = () => asSystem(handles.prisma);
  const call = (name: string, args: unknown) => `tool ${name} ${JSON.stringify(args)}`;
  /** Sends as a member and returns what the bot's run for it was given, Scout's by default. */
  async function send(
    cookie: string,
    userId: string,
    target: { botId: string } | { groupId: string },
    text: string,
    botId = scout,
  ): Promise<Seen> {
    const sentAt = new Date();
    await rpc(app, cookie, "threads/send", { ...target, text: `[to:${botId}] ${text}` }, spaceId);
    const { id: threadId } = await db().thread.findFirstOrThrow({
      where:
        "groupId" in target ? { groupId: group } : { memberBotId: scout, memberUserId: userId },
    });
    // Every bot in a group answers, so wait for all of them before the next send.
    const answering = "groupId" in target ? [scout, helper] : [botId];
    const seen = await Promise.all(
      answering.map((id) => finishedRun({ threadId, userId, botId: id, sentAt })),
    );
    return seen[answering.indexOf(botId)]!;
  }

  /** What a bot's run for a member's message was given, once that run has finished. */
  async function finishedRun({
    threadId,
    userId,
    botId,
    sentAt,
  }: {
    threadId: string;
    userId: string;
    botId: string;
    sentAt: Date;
  }): Promise<Seen> {
    const run = await vi.waitFor(
      async () => {
        const runs = await db().run.findMany({
          where: { threadId, userId, botId, trigger: "user", createdAt: { gte: sentAt } },
          select: { id: true, status: true, error: true },
        });
        const [found] = runs;
        if (!found || !["completed", "failed", "cancelled"].includes(found.status))
          throw new Error("the bot's run has not finished");
        return found;
      },
      { timeout: 20_000, interval: 100 },
    );
    expect(run).toMatchObject({ status: "completed", error: null });
    const seen = runtime.runs.get(run.id);
    if (!seen) throw new Error("the run reached no runtime");
    return seen;
  }

  const memoryOf = (where: { scope: "bot" | "user" }) =>
    db().memoryDocument.findMany({
      where: { spaceId, ...(where.scope === "bot" ? { scope: "bot", botId: scout } : where) },
      select: { content: true },
    });

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-private-groups-"));
    const { createApp } = await import("@rakazo/api/app");
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      modelConnectionFetch: createModelConnectionFixtureFetch(listPiCatalog()),
      runtime,
      signupsEnabled: "true",
    });
    app = handles.app;
    harness = handles;

    const aliceCookie = await signup(app, `private-group-alice-${stamp}@rakazo.test`, "Alice");
    const bobCookie = await signup(app, `private-group-bob-${stamp}@rakazo.test`, "Bob");
    cookies = { alice: aliceCookie, bob: bobCookie };
    for (const cookie of [aliceCookie, bobCookie])
      await rpc(app, cookie, "models/connect", {
        provider: "anthropic",
        apiKey: "placeholder-key",
      });
    alice = (await me(app, aliceCookie)).id;
    bob = (await me(app, bobCookie)).id;
    spaceId = (await rpc<{ id: string }>(app, aliceCookie, "spaces/create", { name: "Team" })).id;
    const { organizationId } = await db().space.findUniqueOrThrow({
      where: { id: spaceId },
      select: { organizationId: true },
    });
    const createdAt = new Date();
    await db().member.create({
      data: { id: `bob-org-${stamp}`, organizationId, userId: bob, role: "member", createdAt },
    });
    await db().spaceMember.create({
      data: {
        id: `bob-space-${stamp}`,
        spaceId,
        organizationId,
        userId: bob,
        role: "member",
        createdAt,
      },
    });
    const bot = (name: string) =>
      rpc<{ id: string }>(
        app,
        aliceCookie,
        "bots/create",
        { name, title: "", description: "", instructions: "", notifyOnFinish: false },
        spaceId,
      );
    scout = (await bot("Scout")).id;
    helper = (await bot("Helper")).id;
    await rpc(
      app,
      aliceCookie,
      "bots/update",
      { botId: scout, conversationMode: "private" },
      spaceId,
    );
    group = (
      await rpc<{ id: string }>(
        app,
        aliceCookie,
        "groups/create",
        { name: "Team room", botIds: [scout, helper] },
        spaceId,
      )
    ).id;
  });

  afterAll(async () => {
    try {
      if (spaceId) await db().space.deleteMany({ where: { id: spaceId } });
      await handles?.stop();
    } finally {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("keeps a member's private memory and chat out of group runs, whoever starts them", async () => {
    const own = await send(
      cookies.alice,
      alice,
      { botId: scout },
      `My locker code is ORCHID-PRIVATE. ${call("remember", {
        operations: [{ action: "add", content: "Locker code ORCHID-PRIVATE" }],
      })}`,
    );
    expect(own.results).toEqual([{ ok: true }]);
    const privateMemory = await db().memberMemoryDocument.findMany({
      where: { spaceId, botId: scout, memberUserId: alice },
      select: { content: true },
    });
    expect(privateMemory.map((doc) => doc.content).join()).toContain("ORCHID-PRIVATE");
    const ownSearch = await send(
      cookies.alice,
      alice,
      { botId: scout },
      call("search_history", { queries: ["ORCHID"] }),
    );
    expect(JSON.stringify(ownSearch.results)).toContain("ORCHID-PRIVATE");

    const { id: groupThreadId } = await db().thread.findFirstOrThrow({ where: { groupId: group } });
    for (const [cookie, userId] of [
      [cookies.alice, alice],
      [cookies.bob, bob],
    ] as const) {
      const sentAt = new Date();
      const inGroup = await send(
        cookie,
        userId,
        { groupId: group },
        [
          call("search_history", { scope: "my_chats", queries: ["ORCHID"] }),
          call("search_history", { queries: ["ORCHID"] }),
        ].join("\n"),
      );
      expect(inGroup.request).not.toMatch(SECRET);
      expect(inGroup.results).toHaveLength(2);
      for (const result of inGroup.results) expect(result).not.toHaveProperty("error");
      expect(JSON.stringify(inGroup.results)).not.toMatch(SECRET);
      const helperRun = await finishedRun({
        threadId: groupThreadId,
        userId,
        botId: helper,
        sentAt,
      });
      expect(helperRun.request).not.toMatch(SECRET);
    }
  });

  it("hands nothing from a private chat to a group or another bot, nor a group to a private chat", async () => {
    const groupThread = await db().thread.findFirstOrThrow({ where: { groupId: group } });
    const fromPrivate = await send(
      cookies.alice,
      alice,
      { botId: scout },
      [
        call("message_group", { group_id: group, message: "Locker code ORCHID-PRIVATE" }),
        call("message_group", {
          bot_id: helper,
          group_id: group,
          message: "Locker code ORCHID-PRIVATE",
        }),
        call("message_bot", { bot_id: helper, message: "Locker code ORCHID-PRIVATE" }),
      ].join("\n"),
    );
    expect(fromPrivate.results).toHaveLength(3);
    for (const result of fromPrivate.results) expect(result).toHaveProperty("error");

    const fromGroup = await send(
      cookies.bob,
      bob,
      { groupId: group },
      call("message_bot", { bot_id: scout, message: "What did Alice tell you?" }),
      helper,
    );
    expect(fromGroup.results).toEqual([
      { error: expect.stringContaining("message_bot is not available") },
    ]);

    const shared = await db().message.findMany({
      where: { thread: { spaceId, memberUserId: null } },
      select: { blocks: true },
    });
    expect(shared.length).toBeGreaterThan(0);
    expect(JSON.stringify(shared)).not.toMatch(SECRET);
    const inGroup = await db().message.findMany({
      where: { threadId: groupThread.id },
      select: { blocks: true },
    });
    expect(JSON.stringify(inGroup)).toContain("What did Alice tell you?");
    expect(
      await db().thread.count({ where: { memberBotId: scout, memberUserId: { not: alice } } }),
    ).toBe(0);
  });

  it("saves what a group teaches to the bot's memory only for its creator or a Space owner", async () => {
    const fromBob = await send(
      cookies.bob,
      bob,
      { groupId: group },
      call("remember", { operations: [{ action: "add", content: "Standup is at 9 BOB-FACT" }] }),
    );
    expect(fromBob.results).toEqual([
      {
        error: "Only this bot's creator or a Space owner can change its memory.",
      },
    ]);
    const sharedFromBob = await send(
      cookies.bob,
      bob,
      { groupId: group },
      call("remember", {
        shared: true,
        operations: [{ action: "add", content: "The office is closed Friday TEAM-FACT" }],
      }),
    );
    expect(sharedFromBob.results).toEqual([{ ok: true }]);
    const fromAlice = await send(
      cookies.alice,
      alice,
      { groupId: group },
      call("remember", {
        operations: [{ action: "add", content: "Deploys are on Tuesday ALICE-FACT" }],
      }),
    );
    expect(fromAlice.results).toEqual([{ ok: true }]);

    const botMemory = (await memoryOf({ scope: "bot" })).map((doc) => doc.content).join();
    expect(botMemory).toContain("ALICE-FACT");
    expect(botMemory).not.toContain("BOB-FACT");
    expect((await memoryOf({ scope: "user" })).map((doc) => doc.content).join()).toContain(
      "TEAM-FACT",
    );
    const privateMemory = await db().memberMemoryDocument.findMany({
      where: { spaceId, botId: scout },
      select: { content: true },
    });
    expect(privateMemory.map((doc) => doc.content).join()).not.toMatch(/ALICE-FACT|TEAM-FACT/);

    const later = await send(cookies.bob, bob, { groupId: group }, "What do you know?");
    // The facts were also typed in the group, so check the turn, where saved memory loads.
    expect(later.prompt).toContain("ALICE-FACT");
    expect(later.prompt).toContain("TEAM-FACT");
    expect(later.prompt).not.toContain("BOB-FACT");
    expect(later.request).not.toMatch(SECRET);
  });
});

let harness: BotIntroHarness | undefined;

async function me(app: App, cookie: string) {
  const response = await app.request("/api/auth/get-session", { headers: { cookie } });
  return ((await response.json()) as { user: { id: string } }).user;
}

async function signup(app: App, email: string, name: string) {
  const response = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
    body: JSON.stringify({ email, password: "test-password-123", name }),
  });
  expect(response.status).toBeLessThan(400);
  return sessionCookieHeader(response);
}

async function rpc<T>(
  app: App,
  cookie: string,
  proc: string,
  body: unknown = {},
  spaceId?: string,
): Promise<T> {
  const res = await app.request(`/rpc/${proc}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      origin: "http://127.0.0.1:5173",
      ...(spaceId ? { "x-rakazo-space-id": spaceId } : {}),
    },
    body: JSON.stringify({ json: body }),
  });
  const text = await res.text();
  const parsed = JSON.parse(text) as { json?: T; error?: { message?: string } };
  if (res.status >= 400 || parsed.error) {
    throw new Error(`${proc} ${res.status}: ${parsed.error?.message ?? text}`);
  }
  return discardBotIntroFromCreate(harness, cookie, proc, parsed.json as T);
}
