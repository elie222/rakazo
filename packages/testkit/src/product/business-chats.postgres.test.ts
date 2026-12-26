import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalArtifactStore } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import type { RunActivityRow, SpaceNavigation } from "@rakazo/contracts";
import { BACKGROUND_HELPER_TRIGGER } from "@rakazo/core";
import { businessComputerSharedWithOthers } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { messagingTools } from "../../../adapters/src/runs/tools/run-tools-messaging.js";
import { pageImageSourceLabels } from "../../../adapters/src/runs/tools/run-tools-page-images.js";
import {
  attachWorkspaceFileToThread,
  storeMcpAppHtml,
} from "../../../adapters/src/storage/thread-artifacts.js";
import { sessionCookieHeader } from "../index.js";
import { asSystem } from "../system-db.js";

const origin = "http://127.0.0.1:5173";
const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

describe.skipIf(!hasDb)("who sees a bot's outside chats", () => {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let handles: Awaited<ReturnType<typeof createApp>>;
  let dataDir = "";
  let spaceId = "";
  let botId = "";
  let customer: Seeded;
  let channel: Seeded;
  let accountOwner: Person;
  let spaceOwner: Person;
  let teammate: Person;

  type Person = Awaited<ReturnType<typeof signUp>>;
  type Seeded = Awaited<ReturnType<typeof seedChat>>;
  const db = () => asSystem(handles.prisma);

  async function signUp(name: string) {
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        email: `${name}-${stamp}@rakazo.test`,
        password: "test-password-123",
        name,
      }),
    });
    expect(response.status).toBeLessThan(400);
    const cookie = sessionCookieHeader(response);
    const session = await handles.app.request("/api/auth/get-session", { headers: { cookie } });
    const { id } = ((await session.json()) as { user: { id: string } }).user;
    const request = (procedure: string, json: unknown = {}) =>
      handles.app.request(`/rpc/${procedure}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie,
          origin,
          ...(spaceId ? { "x-rakazo-space-id": spaceId } : {}),
        },
        body: JSON.stringify({ json }),
      });
    const call = async <T>(procedure: string, json: unknown = {}) => {
      const answer = await request(procedure, json);
      expect(answer.status, procedure).toBe(200);
      return ((await answer.json()) as { json: T }).json;
    };
    return { id, call, request };
  }

  async function seedChat(input: { provider: string; workspaceId: string; name: string }) {
    const owner = { spaceId, userId: accountOwner.id };
    const { thread } = await db().externalConversation.create({
      data: {
        ...owner,
        botId,
        provider: input.provider,
        workspaceId: input.workspaceId,
        externalKey: `${input.name}-${stamp}`,
        conversationId: `${input.provider}:${input.name}`,
        displayName: input.name,
        thread: { create: { ...owner, nextMessageSeq: 2, nextEventSeq: 1 } },
      },
      select: { thread: { select: { id: true } } },
    });
    const threadId = thread!.id;
    const message = await db().message.create({
      data: {
        threadId,
        seq: 0,
        role: "user",
        blocks: [{ kind: "text", text: `${input.name} wrote` }],
      },
    });
    const run = async (
      status: "running" | "completed",
      { threadId, trigger }: { threadId: string; trigger: string },
    ) => {
      const work = { ...owner, botId, threadId, status };
      const task = await db().task.create({ data: { ...work, prompt: `${input.name} wrote` } });
      const { id } = await db().run.create({
        data: {
          ...work,
          taskId: task.id,
          trigger,
          sourceMessageId: message.id,
          completedAt: status === "completed" ? new Date() : null,
        },
      });
      return id;
    };
    const helper = await db().thread.create({
      data: { ...owner, helperBotId: botId, nextEventSeq: 1 },
    });
    const inChat = { threadId, trigger: "messaging" };
    const active = await run("running", inChat);
    const finished = await run("completed", inChat);
    const helping = await run("running", {
      threadId: helper.id,
      trigger: BACKGROUND_HELPER_TRIGGER,
    });
    const files: string[] = [];
    for (const [runId, runThread, name] of [
      [active, threadId, input.name],
      [helping, helper.id, `${input.name} helper`],
    ] as const) {
      await db().event.create({
        data: {
          spaceId,
          threadId: runThread,
          botId,
          runId,
          seq: 0,
          type: "computer.command",
          payload: {
            executionId: name,
            kind: "shell",
            command: name,
            cwd: "/",
            status: "done",
            exitCode: 0,
            output: "",
          },
        },
      });
      const { artifactId } = await attachWorkspaceFileToThread(
        { prisma: db(), artifacts: new LocalArtifactStore(dataDir) },
        {
          ...owner,
          botId,
          runId,
          filePath: `${name}.txt`,
          bytes: new TextEncoder().encode(name),
          operationId: name,
        },
      );
      files.push(artifactId);
    }
    return { threadId, active, finished, files, helper: { threadId: helper.id, active: helping } };
  }

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-business-chats-"));
    const { createApp } = await import("@rakazo/api/app");
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
    });
    spaceOwner = await signUp("space-owner");
    accountOwner = await signUp("account-owner");
    teammate = await signUp("teammate");
    const space = await spaceOwner.call<{ id: string }>("spaces/create", { name: "Team" });
    const { organizationId } = await db().space.findUniqueOrThrow({ where: { id: space.id } });
    for (const { id: userId } of [accountOwner, teammate]) {
      const member = { organizationId, userId, role: "member", createdAt: new Date() };
      await db().member.create({ data: { ...member, id: `org-${userId}` } });
      await db().spaceMember.create({
        data: { ...member, id: `space-${userId}`, spaceId: space.id },
      });
    }
    spaceId = space.id;
    botId = (await accountOwner.call<{ id: string }>("bots/create", { name: "Front desk" })).id;
    await db().run.deleteMany({ where: { botId } });
    channel = await seedChat({ provider: "slack", workspaceId: "T-1", name: "launch" });
    customer = await seedChat({
      provider: "telegram",
      workspaceId: `biz:conn-1:${botId}`,
      name: "Bob",
    });
  });

  afterAll(async () => {
    await handles?.stop();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  async function seenBy(person: Person) {
    const [navigation, active, recent, commands, files] = await Promise.all([
      person.call<SpaceNavigation>("spaces/list"),
      person.call<{ runs: RunActivityRow[] }>("runs/list", { filter: "active" }),
      person.call<{ runs: RunActivityRow[] }>("runs/list", { filter: "recent" }),
      person.call<Array<{ command: string }>>("computer/commands", { botId }),
      person.call<{ items: Array<{ name: string }> }>("artifacts/listSpace"),
    ]);
    return {
      chats: navigation.current.externalConversations
        .map(({ displayName, preview }) => `${displayName}: ${preview}`)
        .sort(),
      active: active.runs.map((run) => run.runId).sort(),
      recent: recent.runs.map((run) => run.runId),
      commands: commands.map(({ command }) => command).sort(),
      files: files.items.map(({ name }) => name).sort(),
    };
  }

  it("shows a Telegram Business chat only to the person whose account it came through", async () => {
    expect(await seenBy(accountOwner)).toEqual({
      chats: ["Bob: Bob wrote", "launch: launch wrote"],
      active: [channel.active, customer.active].sort(),
      recent: [customer.finished],
      commands: ["Bob", "Bob helper", "launch", "launch helper"],
      files: ["Bob helper.txt", "Bob.txt", "launch helper.txt", "launch.txt"],
    });
    for (const other of [spaceOwner, teammate])
      expect(await seenBy(other)).toEqual({
        chats: ["launch: launch wrote"],
        active: [channel.active],
        recent: [channel.finished],
        commands: ["launch", "launch helper"],
        files: ["launch helper.txt", "launch.txt"],
      });
  });

  it("opens a Business chat's file only for that person", async () => {
    const opens = async (person: Person, artifactId: string) =>
      (await person.request("artifacts/get", { botId, artifactId })).status;
    const hiddenApp = await storeMcpAppHtml(
      { prisma: db(), artifacts: new LocalArtifactStore(dataDir) },
      {
        spaceId,
        userId: accountOwner.id,
        botId,
        runId: customer.active,
        operationId: "hidden-app",
        server: "crm",
        html: "<p>private</p>",
      },
    );
    for (const file of [...customer.files, hiddenApp]) {
      expect(await opens(accountOwner, file)).toBe(200);
      expect(await opens(spaceOwner, file)).toBe(404);
      expect(await opens(teammate, file)).toBe(404);
    }
    expect(await opens(teammate, channel.files[0]!)).toBe(200);
  });

  it("lets the bot use only the Business chat's own files, not its person's other private ones", async () => {
    const save = async (name: string, runId?: string) => {
      const { id } = await db().artifact.create({
        data: {
          spaceId,
          botId,
          runId,
          userId: accountOwner.id,
          memberUserId: accountOwner.id,
          name,
          mimeType: "image/png",
          size: 1,
          hash: name,
          storageKey: name,
        },
      });
      return id;
    };
    const sent = await save("sent.png");
    const made = await save("made.png", customer.active);
    const secret = await save("secret.png");
    await db().message.create({
      data: {
        threadId: customer.threadId,
        seq: 1,
        role: "user",
        blocks: [
          { kind: "image", artifactId: sent, name: "sent.png", mimeType: "image/png", size: 1 },
        ],
      },
    });
    const usable = async ({ threadId, active }: Seeded) =>
      pageImageSourceLabels(
        {
          run: { id: active, spaceId, userId: accountOwner.id },
          bot: { id: botId },
          thread: await db().thread.findUniqueOrThrow({ where: { id: threadId } }),
          privateMemberUserId: null,
          deps: { prisma: db() },
        } as never,
        { sent, made, secret },
      );
    expect(await usable(customer)).toEqual({
      sent: "chat file sent.png",
      made: "chat file made.png",
      secret,
    });
    expect(await usable(channel)).toEqual({ sent, made, secret });
  });

  it("keeps a Business chat's files from groups and other bots, and lets text through", async () => {
    const peer = await accountOwner.call<{ id: string }>("bots/create", { name: "Courier" });
    const group = await accountOwner.call<{ id: string }>("groups/create", {
      name: "Dispatch",
      botIds: [botId, peer.id],
    });
    const send = async (
      { threadId, active }: { threadId: string; active: string },
      tool: "message_bot" | "message_group",
      args: { message: string; files?: string[]; bot_id?: string; group_id?: string },
      sharesComputer = false,
    ) =>
      messagingTools[tool]!(
        {
          run: await db().run.findUniqueOrThrow({ where: { id: active } }),
          // On a computer of its own, files are copied; on the peer's, they are named by path.
          bot: {
            ...(await db().bot.findUniqueOrThrow({ where: { id: botId } })),
            ...(sharesComputer ? {} : { computerId: null }),
          },
          thread: await db().thread.findUniqueOrThrow({ where: { id: threadId } }),
          privateMemberUserId: null,
          secrets: [],
          source: {},
          state: { reply: {} },
          context: {},
          computer: { mode: "team", get: async () => ({}) },
          deps: {
            prisma: db(),
            artifacts: new LocalArtifactStore(dataDir),
            sandbox: {
              readFile: async () => new TextEncoder().encode("contents"),
              listFiles: async (_: unknown, folder: string) => [{ path: `${folder}/path.txt` }],
            },
            events: { notify: async () => {}, publishSpaceChange: async () => {} },
            jobs: { enqueueRun: async () => {} },
          },
        } as never,
        {
          name: tool,
          args,
          executionId: args.message,
          effectKey: `${active}:${args.message}`,
          finish: async (result: unknown) => result,
        } as never,
      );
    const toBot = { bot_id: peer.id };
    const toGroup = { group_id: group.id };
    const refused = [];
    for (const chat of [customer, customer.helper])
      refused.push(
        await send(chat, "message_bot", { ...toBot, message: "a", files: ["bot.txt"] }),
        await send(chat, "message_group", { ...toGroup, message: "b", files: ["group.txt"] }),
        await send(chat, "message_group", {
          ...toBot,
          ...toGroup,
          message: "c",
          files: ["handoff.txt"],
        }),
        await send(chat, "message_bot", { ...toBot, message: "d", files: ["path.txt"] }, true),
      );
    for (const other of [spaceOwner, teammate])
      expect((await seenBy(other)).files).toEqual(["launch helper.txt", "launch.txt"]);
    for (const result of refused)
      expect(result).toEqual({ error: expect.stringContaining("Send the text without files") });

    expect(await send(customer, "message_bot", { ...toBot, message: "text" })).toMatchObject({
      ok: true,
    });
    expect(await send(customer, "message_group", { ...toGroup, message: "text" })).toMatchObject({
      ok: true,
    });
    expect(
      await send(channel, "message_group", {
        ...toGroup,
        message: "shared",
        files: ["shared.txt"],
      }),
    ).toMatchObject({ ok: true });
    expect((await seenBy(teammate)).files).toEqual([
      "launch helper.txt",
      "launch.txt",
      "shared.txt",
    ]);
  });

  it("shows the bot busy with a Business chat only to that person", async () => {
    await db().run.update({ where: { id: channel.active }, data: { status: "completed" } });
    const peer = await accountOwner.call<{ id: string }>("bots/create", { name: "Peer" });
    const group = await accountOwner.call<{ id: string }>("groups/create", {
      name: "Desk",
      botIds: [botId, peer.id],
    });
    type Statuses = Array<{ id?: string; botId?: string; status: string }>;
    const seen = async (person: Person) => {
      const bots = await person.call<Statuses>("bots/list");
      const groups = await person.call<Array<{ members: Statuses }>>("groups/list");
      const opened = await person.call<{ members: Statuses }>("threads/get", { groupId: group.id });
      return [bots, groups[0]!.members, opened.members].map(
        (rows) => rows.find((row) => (row.botId ?? row.id) === botId)?.status,
      );
    };
    expect(await seen(accountOwner)).toEqual(["running", "running", "running"]);
    expect(await seen(spaceOwner)).toEqual(["idle", "idle", "idle"]);
    expect(await seen(teammate)).toEqual(["idle", "idle", "idle"]);
  });

  it("keeps Business chats off a computer that another Space member can reach", async () => {
    const sharedBot = await db().bot.findUniqueOrThrow({
      where: { id: botId },
      select: { id: true, spaceId: true, access: true, computer: { select: { scope: true } } },
    });
    expect(await businessComputerSharedWithOthers(db(), sharedBot, accountOwner.id)).toBe(true);

    const soloBot = await spaceOwner.call<{ id: string }>("bots/create", {
      name: "Solo",
      computerMode: "dedicated",
    });
    await db().bot.update({ where: { id: soloBot.id }, data: { access: "selected" } });
    const restricted = await db().bot.findUniqueOrThrow({
      where: { id: soloBot.id },
      select: { id: true, spaceId: true, access: true, computer: { select: { scope: true } } },
    });
    expect(await businessComputerSharedWithOthers(db(), restricted, spaceOwner.id)).toBe(false);
    expect(await businessComputerSharedWithOthers(db(), restricted, accountOwner.id)).toBe(true);
  });
});
