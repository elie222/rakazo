import { os } from "@orpc/server";
import type { VerifiedApiKey } from "@rakazo/auth";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { BotAccessDeps } from "./bot-access.js";
import { createBotAccess, presentedApiKey } from "./bot-access.js";

type Bot = { id: string; name: string };

const BOTS: Record<string, Bot[]> = {
  "space-mine": [
    { id: "bot-a", name: "Scout" },
    { id: "bot-b", name: "Twin" },
  ],
  "space-team": [{ id: "bot-c", name: "Twin" }],
  // A Space the caller does not belong to.
  "space-other": [{ id: "bot-x", name: "Private" }],
};
const MEMBER_OF = ["space-mine", "space-team"];

const CHAT_MESSAGES = [
  {
    id: "m1",
    threadId: "thread-1",
    seq: 1,
    role: "user",
    blocks: [{ kind: "text", text: "Where is my order?" }],
    author: { id: "user-1", name: "Me" },
    createdAt: "2026-12-11T09:30:00.000Z",
  },
  {
    id: "m2",
    threadId: "thread-1",
    seq: 2,
    role: "bot",
    botId: "bot-c",
    blocks: [
      { kind: "text", text: "It shipped yesterday." },
      {
        kind: "file",
        artifactId: "att-1",
        mimeType: "application/pdf",
        name: "tracking.pdf",
        size: 18240,
      },
    ],
    runId: "run-chat",
    createdAt: "2026-12-11T09:30:04.000Z",
  },
  {
    id: "m3",
    threadId: "thread-1",
    seq: 3,
    role: "system",
    blocks: [{ kind: "text", text: "hidden" }],
    createdAt: "2026-12-11T09:30:05.000Z",
  },
  {
    id: "m4",
    threadId: "thread-1",
    seq: 4,
    role: "bot",
    botId: "bot-c",
    blocks: [{ kind: "ask", text: "Anything else?" }],
    runId: "run-chat",
    createdAt: "2026-12-11T09:30:06.000Z",
  },
];

function setup(
  verified: VerifiedApiKey = { ok: true, userId: "user-1", keyId: "key-1" },
  // The task the send names: in a shared Space, another member's run can hold the chat.
  sentTaskId = "task-sent",
  messageRun: { id: string; userId: string; taskId: string } | null = null,
  pausedSpaces: string[] = [],
) {
  const listedFor: string[] = [];
  const sentAs: Array<{ actor: Actor; botId: string }> = [];
  const chatInputs: unknown[] = [];
  const router = os.$context<{ actor: Actor }>().router({
    bots: {
      list: os.$context<{ actor: Actor }>().handler(({ context }) => {
        listedFor.push(context.actor.spaceId);
        return BOTS[context.actor.spaceId] ?? [];
      }),
      get: os.handler(({ input }) => {
        if (
          !input ||
          typeof input !== "object" ||
          !("botId" in input) ||
          typeof input.botId !== "string"
        )
          throw new Error("No bot id");
        const bot = Object.values(BOTS)
          .flat()
          .find((row) => row.id === input.botId);
        if (!bot) throw new Error("No bot");
        return { id: bot.id, name: bot.name, spaceId: "space-team" };
      }),
    },
    threads: {
      head: os.handler(() => ({ threadId: "thread-1", cursor: 7 })),
      messages: os.handler(({ input }) => {
        chatInputs.push(input);
        return {
          threadId: "thread-1",
          messages: CHAT_MESSAGES,
          olderCursor: 1,
          newerCursor: 3,
        };
      }),
      send: os.$context<{ actor: Actor }>().handler(({ context, input }) => {
        if (
          !input ||
          typeof input !== "object" ||
          !("botId" in input) ||
          typeof input.botId !== "string"
        )
          throw new Error("No bot id");
        sentAs.push({ actor: context.actor, botId: input.botId });
        return { taskId: sentTaskId, runId: "run-1", seq: 8 };
      }),
    },
  });
  const tasks = [
    { id: "task-1", userId: "user-1", spaceId: "space-mine", botId: "bot-a" },
    { id: "task-sent", userId: "user-1", spaceId: "space-team", botId: "bot-c" },
    { id: "task-next", userId: "user-1", spaceId: "space-mine", botId: "bot-a" },
    { id: "task-peer", userId: "user-2", spaceId: "space-team", botId: "bot-c" },
    { id: "task-own-queued", userId: "user-1", spaceId: "space-team", botId: "bot-c" },
    { id: "task-theirs", userId: "user-2", spaceId: "space-mine", botId: "bot-a" },
  ];
  const at = new Date("2026-11-25T00:00:00Z");
  const callbacks = new Map<string, { url: string; issuerKeyId: string }>([
    ["task-1", { url: "https://hooks.example.test/a", issuerKeyId: "key-first" }],
  ]);
  const enqueueIn = vi.fn(async () => undefined);
  const enqueue = vi.fn(async () => undefined);
  const prisma = {
    $transaction: async (work: (tx: unknown) => unknown) => work(prisma),
    space: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({
        pausedAt: pausedSpaces.includes(where.id) ? at : null,
      })),
    },
    taskCallback: {
      findUnique: vi.fn(
        async ({ where }: { where: { taskId: string } }) => callbacks.get(where.taskId) ?? null,
      ),
      upsert: vi.fn(
        async ({ create }: { create: { taskId: string; url: string; issuerKeyId: string } }) => {
          callbacks.set(create.taskId, { url: create.url, issuerKeyId: create.issuerKeyId });
        },
      ),
    },
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === "user-1" ? { email: "user@rakazo.test", deactivatedAt: null } : null,
      ),
    },
    spaceMember: {
      findMany: vi.fn(async () =>
        MEMBER_OF.map((spaceId) => ({
          spaceId,
          space: { name: spaceId, pausedAt: pausedSpaces.includes(spaceId) ? at : null },
        })),
      ),
      findFirst: vi.fn(async ({ where }: { where: { spaceId: string } }) =>
        MEMBER_OF.includes(where.spaceId) ? { spaceId: where.spaceId } : null,
      ),
    },
    task: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, string> }) => {
        const task = tasks.find((row) =>
          Object.entries(where).every(([key, value]) => row[key as keyof typeof row] === value),
        );
        return task && { ...task, createdAt: at, updatedAt: at, runs: [] };
      }),
    },
    message: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => (messageRun ? { runId: messageRun.id } : { runId: null })),
    },
    bot: {
      count: vi.fn(
        async ({
          where,
        }: {
          where: {
            OR: [{ id: string }, { name: { equals: string } }];
            spaceId: { in: string[] };
          };
        }) => {
          const [{ id }, { name }] = where.OR;
          return where.spaceId.in.filter((spaceId) =>
            BOTS[spaceId]?.some(
              (bot) => bot.id === id || bot.name.toLowerCase() === name.equals.toLowerCase(),
            ),
          ).length;
        },
      ),
    },
    run: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
        messageRun && messageRun.id === where.id && messageRun.userId === where.userId
          ? { taskId: messageRun.taskId }
          : null,
      ),
      findMany: vi.fn(async () => [{ id: "run-chat", taskId: "task-chat" }]),
    },
  } as unknown as PrismaClient;
  const access = createBotAccess({
    prisma,
    auth: { verifyApiKey: vi.fn(async () => verified) },
    router: router as unknown as BotAccessDeps["router"],
    jobs: { enqueue, enqueueIn },
    taskCallbackRootKey: "root",
  });
  const caller = { userId: "user-1", email: "user@rakazo.test", keyId: "key-1" };
  return { access, caller, listedFor, sentAs, chatInputs, prisma, callbacks, enqueueIn };
}

const withKey = (value = "rkz_key") => new Headers({ authorization: `Bearer ${value}` });

describe("presentedApiKey", () => {
  it("reads a bearer key, as OpenAI clients send it, or an x-api-key header", () => {
    expect(presentedApiKey(withKey("rkz_abc"))).toBe("rkz_abc");
    expect(presentedApiKey(new Headers({ "x-api-key": "rkz_abc" }))).toBe("rkz_abc");
    expect(presentedApiKey(new Headers())).toBeNull();
  });
});

describe("API key authentication", () => {
  it("refuses a request without a key", async () => {
    const { access } = setup();
    await expect(access.authenticate(new Headers())).rejects.toMatchObject({
      kind: "UNAUTHORIZED",
    });
  });

  it("refuses a key the auth library does not accept", async () => {
    const { access } = setup({ ok: false, reason: "invalid" });
    await expect(access.authenticate(withKey())).rejects.toMatchObject({ kind: "UNAUTHORIZED" });
  });

  it("asks a rate-limited key to wait", async () => {
    const { access } = setup({ ok: false, reason: "rate_limited", retryAfterMs: 29_500 });
    await expect(access.authenticate(withKey())).rejects.toMatchObject({
      kind: "TOO_MANY_REQUESTS",
      retryAfterSeconds: 30,
    });
  });

  it("refuses a key whose account is gone", async () => {
    const { access } = setup({ ok: true, userId: "deleted-user", keyId: "key-1" });
    await expect(access.authenticate(withKey())).rejects.toMatchObject({ kind: "UNAUTHORIZED" });
  });

  it("acts as the key's person", async () => {
    const { access, caller } = setup();
    await expect(access.authenticate(withKey())).resolves.toEqual(caller);
  });
});

describe("bot access", () => {
  it("lists bots only from the Spaces the person belongs to, as that member", async () => {
    const { access, caller, listedFor } = setup();
    const bots = await access.listBots(caller);
    expect(bots.map((bot) => bot.id)).toEqual(["bot-a", "bot-b", "bot-c"]);
    expect(listedFor.sort()).toEqual([...MEMBER_OF].sort());
  });

  it("sends in the bot's own Space, as the person", async () => {
    const { access, caller, sentAs } = setup();
    const { task } = await access.createTask(caller, { bot: "bot-c", text: "Watch for news" });
    expect(sentAs).toEqual([
      {
        actor: expect.objectContaining({ userId: "user-1", spaceId: "space-team" }),
        botId: "bot-c",
      },
    ]);
    expect(task).toMatchObject({ id: "task-sent", status: "working", output: "" });
  });

  it("reports the person's own task when another member's run holds the chat", async () => {
    const queued = setup(undefined, "task-peer", {
      id: "run-own",
      userId: "user-1",
      taskId: "task-own-queued",
    });
    await expect(
      queued.access.createTask(queued.caller, { bot: "bot-c", text: "hi" }),
    ).resolves.toMatchObject({ task: { id: "task-own-queued" } });
    const absorbed = setup(undefined, "task-peer");
    await expect(
      absorbed.access.createTask(absorbed.caller, { bot: "bot-c", text: "hi" }),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
  });

  it("finds a bot by a name only it has, and refuses a shared name", async () => {
    const { access, caller } = setup();
    await expect(access.resolveBot(caller, "scout")).resolves.toMatchObject({ id: "bot-a" });
    await expect(access.resolveBot(caller, "Twin")).rejects.toMatchObject({ kind: "BAD_REQUEST" });
  });

  it("never reaches a bot in a Space the person is not in", async () => {
    const { access, caller, sentAs } = setup();
    for (const ref of ["bot-x", "Private"])
      await expect(access.createTask(caller, { bot: ref, text: "hi" })).rejects.toMatchObject({
        kind: "NOT_FOUND",
      });
    expect(sentAs).toEqual([]);
  });

  it("leaves a paused Space's bots out of the list", async () => {
    const { access, caller, listedFor } = setup(undefined, undefined, null, ["space-team"]);
    const bots = await access.listBots(caller);
    expect(bots.map((bot) => bot.id)).toEqual(["bot-a", "bot-b"]);
    expect(listedFor).toEqual(["space-mine"]);
  });

  it.each([
    { bot: "bot-c", paused: ["space-team"] },
    { bot: "Twin", paused: MEMBER_OF },
  ])(
    "refuses a task for a paused Space's bot named $bot with the paused error",
    async ({ bot, paused }) => {
      const { access, caller, sentAs } = setup(undefined, undefined, null, paused);
      await expect(access.createTask(caller, { bot, text: "hi" })).rejects.toMatchObject({
        code: "SPACE_PAUSED",
        message: "This space is paused",
      });
      expect(sentAs).toEqual([]);
    },
  );

  it("reports a follow-up's new task to the address the first one used", async () => {
    const { access, caller, callbacks, enqueueIn } = setup(undefined, "task-next");
    const { task } = await access.sendToTask(caller, "task-1", "Keep going");
    expect(task.id).toBe("task-next");
    // Signed with the first callback's key, so the receiver's secret still checks.
    expect(callbacks.get("task-next")).toEqual({
      url: "https://hooks.example.test/a",
      issuerKeyId: "key-first",
    });
    expect(enqueueIn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: "task.callback", payload: { taskId: "task-next" } }),
    );
  });

  it("leaves a joined task's own callback address alone", async () => {
    const { access, caller, callbacks } = setup(undefined, "task-next");
    callbacks.set("task-next", { url: "https://hooks.example.test/b", issuerKeyId: "key-other" });
    await access.sendToTask(caller, "task-1", "Keep going");
    expect(callbacks.get("task-next")).toEqual({
      url: "https://hooks.example.test/b",
      issuerKeyId: "key-other",
    });
  });

  it("reads only the person's own tasks", async () => {
    const { access, caller } = setup();
    await expect(access.getTask(caller, "task-1")).resolves.toMatchObject({
      task: { id: "task-1", bot_id: "bot-a" },
      cursor: 7,
    });
    await expect(access.getTask(caller, "task-theirs")).rejects.toMatchObject({
      kind: "NOT_FOUND",
    });
  });
});

describe("chat history", () => {
  it("pages the conversation with one bot", async () => {
    const { access, caller, chatInputs } = setup();
    const page = await access.listBotMessages(caller, "space-team", "bot-c", { limit: 2 });

    expect(page.data).toHaveLength(3);
    expect(page.data[0]).toMatchObject({
      id: "m1",
      role: "user",
      text: "Where is my order?",
      task_id: null,
      sender: { type: "person", id: "user-1", name: "Me", self: true },
    });
    expect(page.data[1]).toMatchObject({
      id: "m2",
      role: "assistant",
      text: "It shipped yesterday.",
      task_id: "task-chat",
      sender: { type: "bot", id: "bot-c", name: "Twin" },
      attachments: [
        { id: "att-1", name: "tracking.pdf", content_type: "application/pdf", size: 18240 },
      ],
    });
    expect(page.data[2]).toMatchObject({
      id: "m4",
      role: "assistant",
      text: "Anything else?",
      task_id: "task-chat",
    });
    expect(page.has_more).toBe(true);
    expect(page.next_cursor).not.toBeNull();
    expect(chatInputs[0]).toMatchObject({ botId: "bot-c", limit: 2 });

    await access.listBotMessages(caller, "space-team", "bot-c", {
      limit: 2,
      before: page.next_cursor!,
    });
    expect(chatInputs[1]).toMatchObject({ botId: "bot-c", before: 1, limit: 2 });

    const newerCursor = Buffer.from(
      JSON.stringify({ v: 1, threadId: "thread-1", seq: 3 }),
    ).toString("base64url");
    const newer = await access.listBotMessages(caller, "space-team", "bot-c", {
      limit: 2,
      after: newerCursor,
    });
    expect(chatInputs[2]).toMatchObject({ botId: "bot-c", after: 3, limit: 2 });
    expect(newer.has_more).toBe(true);
  });

  it("rejects a cursor from another conversation", async () => {
    const { access, caller } = setup();
    const foreign = Buffer.from(JSON.stringify({ v: 1, threadId: "other", seq: 1 })).toString(
      "base64url",
    );
    await expect(
      access.listBotMessages(caller, "space-team", "bot-c", { limit: 2, before: foreign }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
  });

  it("refuses a Space the caller is not in", async () => {
    const { access, caller } = setup();
    await expect(
      access.listBotMessages(caller, "space-other", "bot-x", { limit: 2 }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });
});
