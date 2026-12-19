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

type FakeMessage = {
  id: string;
  threadId: string;
  seq: number;
  role: string;
  blocks: unknown[];
  botId?: string;
  author?: { id: string; name: string };
  authorUserId?: string;
  runId?: string;
  createdAt: Date;
};

const CHAT_MESSAGES = [
  {
    id: "m1",
    threadId: "thread-1",
    seq: 1,
    role: "user",
    blocks: [{ kind: "text", text: "Where is my order?" }],
    author: { id: "user-1", name: "Me" },
    authorUserId: "user-1",
    createdAt: new Date("2026-12-11T09:30:00.000Z"),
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
    createdAt: new Date("2026-12-11T09:30:04.000Z"),
  },
  {
    id: "m3",
    threadId: "thread-1",
    seq: 3,
    role: "system",
    blocks: [{ kind: "text", text: "hidden" }],
    createdAt: new Date("2026-12-11T09:30:05.000Z"),
  },
  {
    id: "m4",
    threadId: "thread-1",
    seq: 4,
    role: "bot",
    botId: "bot-c",
    blocks: [{ kind: "ask", text: "Anything else?" }],
    runId: "run-chat",
    createdAt: new Date("2026-12-11T09:30:06.000Z"),
  },
];

function setup(
  verified: VerifiedApiKey = { ok: true, userId: "user-1", keyId: "key-1" },
  // The task the send names: in a shared Space, another member's run can hold the chat.
  sentTaskId = "task-sent",
  messageRun: { id: string; userId: string; taskId: string } | null = null,
  pausedSpaces: string[] = [],
  chatMessages: FakeMessage[] = CHAT_MESSAGES,
  options: {
    spaceRole?: "owner" | "member";
    botAccess?: "space" | "selected";
    botMembers?: string[];
  } = {},
) {
  const listedFor: string[] = [];
  const sentAs: Array<{ actor: Actor; botId: string }> = [];
  let prunedUpToSeq: number | null = null;
  const router = os.$context<{ actor: Actor }>().router({
    bots: {
      list: os.$context<{ actor: Actor }>().handler(({ context }) => {
        listedFor.push(context.actor.spaceId);
        return BOTS[context.actor.spaceId] ?? [];
      }),
    },
    threads: {
      head: os.handler(() => ({ threadId: "thread-1", cursor: 7 })),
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
    $transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(prisma)),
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
      findMany: vi.fn(async ({ where }: { where?: { id?: { in?: string[] } } } = {}) => {
        const ids = where?.id?.in;
        return [
          { id: "user-1", name: "Me" },
          { id: "user-2", name: "Other" },
        ].filter((row) => !ids || ids.includes(row.id));
      }),
    },
    spaceMember: {
      findMany: vi.fn(async () =>
        MEMBER_OF.map((spaceId) => ({
          spaceId,
          space: { name: spaceId, pausedAt: pausedSpaces.includes(spaceId) ? at : null },
        })),
      ),
      findFirst: vi.fn(
        async ({
          where,
          select,
        }: {
          where: { spaceId: string };
          select?: Record<string, unknown>;
        }) => {
          if (!MEMBER_OF.includes(where.spaceId)) return null;
          if (select?.space)
            return {
              role: options.spaceRole ?? "member",
              space: { pausedAt: pausedSpaces.includes(where.spaceId) ? at : null },
            };
          return { spaceId: where.spaceId };
        },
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
    event: {
      findFirst: vi.fn(async ({ where }: { where: { threadId: string } }) =>
        where.threadId === "thread-1" ? { seq: 10 } : null,
      ),
      findMany: vi.fn(
        async ({
          where,
          take,
        }: {
          where: { threadId: string; seq: { gt: number } };
          take?: number;
        }) => {
          const events = [
            { seq: 11, type: "thread.message.updated", payload: { messageId: "m2" } },
            { seq: 12, type: "thread.message.updated", payload: { messageId: "m4" } },
            { seq: 13, type: "thread.cleared", payload: {} },
          ];
          return events.filter((event) => event.seq > where.seq.gt).slice(0, take);
        },
      ),
    },
    message: {
      findMany: vi.fn(
        async ({
          where,
          orderBy,
          take,
        }: {
          where: { threadId: string; id?: { in?: string[] }; seq?: { lt?: number; gt?: number } };
          orderBy?: { seq?: "asc" | "desc" };
          take?: number;
        }) => {
          let rows = chatMessages.filter((message) => message.threadId === where.threadId);
          if (where.id?.in) {
            rows = rows.filter((message) => where.id!.in!.includes(message.id));
          }
          if (where.seq?.lt !== undefined) {
            rows = rows.filter((message) => message.seq < where.seq!.lt!);
          }
          if (where.seq?.gt !== undefined) {
            rows = rows.filter((message) => message.seq > where.seq!.gt!);
          }
          const direction = orderBy?.seq === "desc" ? -1 : 1;
          rows = [...rows].sort((left, right) => (left.seq - right.seq) * direction);
          return take === undefined ? rows : rows.slice(0, take);
        },
      ),
      findFirst: vi.fn(async () => (messageRun ? { runId: messageRun.id } : { runId: null })),
    },
    bot: {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { id: string; spaceId: string; AND?: Array<Record<string, unknown>> };
        }) => {
          if (where.spaceId !== "space-team") return null;
          const row =
            where.id === "bot-c"
              ? { id: "bot-c", name: "Twin", conversationMode: "shared" }
              : where.id === "bot-empty"
                ? { id: "bot-empty", name: "Empty", conversationMode: "shared" }
                : null;
          if (!row) return null;
          const visibleWhere = where.AND?.[0] as
            | { OR?: Array<Record<string, unknown>> }
            | undefined;
          if (visibleWhere?.OR?.length) {
            const access = options.botAccess ?? "space";
            const canSee = visibleWhere.OR.some((branch) => {
              if (Object.keys(branch).length === 0) return true;
              if (typeof branch.access === "string") return access === branch.access;
              if (typeof branch.userId === "string") return false;
              const members = branch.members as { some?: { userId?: string } } | undefined;
              return Boolean(
                members?.some?.userId && (options.botMembers ?? []).includes(members.some.userId),
              );
            });
            if (!canSee) return null;
          }
          return row;
        },
      ),
      count: vi.fn(
        async ({
          where,
        }: {
          where: {
            AND: [
              { OR: [{ id: string }, { name: { equals: string } }] },
              { OR: Array<{ spaceId: { in: string[] } }> },
            ];
          };
        }) => {
          const [{ id }, { name }] = where.AND[0].OR;
          const spaceIds = where.AND[1].OR.flatMap((branch) => branch.spaceId.in);
          return spaceIds.filter((spaceId) =>
            BOTS[spaceId]?.some(
              (bot) => bot.id === id || bot.name.toLowerCase() === name.equals.toLowerCase(),
            ),
          ).length;
        },
      ),
    },
    thread: {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: { spaceId: string; botId?: string; memberBotId?: string; memberUserId?: string };
        }) => {
          if (where.spaceId !== "space-team") return null;
          if (where.botId === "bot-c")
            return { id: "thread-1", historyPrunedUpToSeq: prunedUpToSeq };
          return null;
        },
      ),
    },
    run: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) =>
        messageRun && messageRun.id === where.id && messageRun.userId === where.userId
          ? { taskId: messageRun.taskId }
          : null,
      ),
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: { id?: { in?: string[] }; trigger?: { in?: string[] } };
        } = {}) => {
          const runs = [
            { id: "run-chat", userId: "user-1", taskId: "task-chat", trigger: "created" },
            { id: "run-other", userId: "user-2", taskId: "task-other", trigger: "created" },
            { id: "run-peer", userId: "user-2", taskId: "task-peer", trigger: "created" },
          ];
          const ids = where?.id?.in;
          const triggers = where?.trigger?.in;
          return runs.filter(
            (run) =>
              (!ids || ids.includes(run.id)) && (!triggers || triggers.includes(run.trigger)),
          );
        },
      ),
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
  return {
    access,
    caller,
    listedFor,
    sentAs,
    prisma,
    callbacks,
    enqueueIn,
    setPrunedUpToSeq: (value: number | null) => {
      prunedUpToSeq = value;
    },
  };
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
  it("pages the conversation with one bot from the newest message", async () => {
    const { access, caller } = setup();
    const all = await access.listBotMessages(caller, "space-team", "bot-c", { limit: 4 });
    expect(all.data.map((message) => message.id)).toEqual(["m1", "m2", "m4"]);
    expect(all.has_more).toBe(false);
    expect(all.next_cursor).toBeNull();
    expect(all.latest_cursor).not.toBeNull();
    expect(all.data[0]).toMatchObject({
      role: "user",
      text: "Where is my order?",
      task_id: null,
      sender: { type: "person", id: "user-1", name: "Me", self: true },
    });
    expect(all.data[1]).toMatchObject({
      role: "assistant",
      text: "It shipped yesterday.",
      task_id: "task-chat",
      sender: { type: "bot", id: "bot-c", name: "Twin" },
      attachments: [
        { id: "att-1", name: "tracking.pdf", content_type: "application/pdf", size: 18240 },
      ],
    });

    const newest = await access.listBotMessages(caller, "space-team", "bot-c", { limit: 2 });
    expect(newest.data.map((message) => message.id)).toEqual(["m4"]);
    expect(newest.has_more).toBe(true);
    const older = await access.listBotMessages(caller, "space-team", "bot-c", {
      limit: 2,
      before: newest.next_cursor!,
    });
    expect(older.data.map((message) => message.id)).toEqual(["m1", "m2"]);
    expect(older.has_more).toBe(false);
    expect(older.latest_cursor).toBeNull();
    const newer = await access.listBotMessages(caller, "space-team", "bot-c", {
      limit: 2,
      after: all.latest_cursor!,
    });
    expect(newer.data.map((message) => message.id)).toEqual(["m2", "m4"]);
    expect(newer.has_more).toBe(true);
    expect(newer.latest_cursor).not.toBeNull();
    expect(newer.reset).toBe(false);

    const cleared = await access.listBotMessages(caller, "space-team", "bot-c", {
      limit: 10,
      after: all.latest_cursor!,
    });
    expect(cleared.reset).toBe(true);
    expect(cleared.data).toEqual([]);
    expect(cleared.latest_cursor).not.toBeNull();
  });

  it("returns only visible history and the caller's own task links", async () => {
    const messages = [
      {
        id: "channel",
        threadId: "thread-1",
        seq: 1,
        role: "user",
        blocks: [
          {
            kind: "channel_message",
            provider: "slack",
            channelId: "channel-1",
            fromAddress: "customer@example.test",
            fromLabel: "Customer",
            text: "Hello from Slack",
          },
        ],
        createdAt: new Date("2026-12-11T10:00:00.000Z"),
      },
      {
        id: "delivery",
        threadId: "thread-1",
        seq: 2,
        role: "bot",
        botId: "bot-c",
        blocks: [{ kind: "delivery" }, { kind: "text", text: "hidden prompt" }],
        createdAt: new Date("2026-12-11T10:00:01.000Z"),
      },
      {
        id: "peer",
        threadId: "thread-1",
        seq: 3,
        role: "bot",
        botId: "bot-c",
        blocks: [
          {
            kind: "bot_message_received",
            fromBotId: "bot-peer",
            fromBotName: "Peer",
            text: "Peer says hi",
            hasSharedFiles: true,
          },
          {
            kind: "file",
            artifactId: "att-peer",
            mimeType: "application/pdf",
            name: "peer.pdf",
            size: 10,
          },
        ],
        runId: "run-peer",
        createdAt: new Date("2026-12-11T10:00:02.000Z"),
      },
      {
        id: "other",
        threadId: "thread-1",
        seq: 4,
        role: "user",
        blocks: [{ kind: "text", text: "Other member" }],
        author: { id: "user-2", name: "Other" },
        authorUserId: "user-2",
        runId: "run-other",
        createdAt: new Date("2026-12-11T10:00:03.000Z"),
      },
      {
        id: "own",
        threadId: "thread-1",
        seq: 5,
        role: "bot",
        botId: "bot-c",
        blocks: [{ kind: "text", text: "Reply" }],
        runId: "run-chat",
        createdAt: new Date("2026-12-11T10:00:04.000Z"),
      },
      {
        id: "ask",
        threadId: "thread-1",
        seq: 6,
        role: "bot",
        botId: "bot-c",
        blocks: [
          {
            kind: "ask",
            text: "Pick a color",
            actions: [
              { id: "red", label: "Red" },
              { id: "blue", label: "Blue" },
            ],
            status: "answered",
            answer: "blue",
          },
        ],
        runId: "run-chat",
        createdAt: new Date("2026-12-11T10:00:05.000Z"),
      },
      {
        id: "tool",
        threadId: "thread-1",
        seq: 7,
        role: "bot",
        botId: "bot-c",
        blocks: [
          {
            kind: "tool_question",
            question: {
              source: "Jira",
              message: "Which project?",
              fields: [
                { name: "project", label: "Project", type: "text", required: true, maxLength: 200 },
              ],
            },
            status: "pending",
            expiresAt: "2026-12-11T11:00:00.000Z",
            publicKey: "public-key",
          },
        ],
        runId: "run-chat",
        createdAt: new Date("2026-12-11T10:00:06.000Z"),
      },
    ];
    const { access, caller } = setup(undefined, "task-sent", null, [], messages);
    const page = await access.listBotMessages(caller, "space-team", "bot-c", { limit: 10 });
    expect(page.data.map((message) => message.id)).toEqual([
      "channel",
      "other",
      "own",
      "ask",
      "tool",
    ]);
    expect(page.data[0]).toMatchObject({
      text: "Hello from Slack",
      sender: { type: "person", name: "Customer" },
      task_id: null,
    });
    expect(page.data[1]).toMatchObject({
      text: "Other member",
      sender: { type: "person", id: "user-2", name: "Other", self: false },
      task_id: null,
    });
    expect(page.data[2]).toMatchObject({
      text: "Reply",
      sender: { type: "bot", id: "bot-c", name: "Twin" },
      task_id: "task-chat",
    });
    expect(page.data[3]).toMatchObject({
      text: "Pick a color\n\n- A. Red\n- B. Blue ✓",
      sender: { type: "bot", id: "bot-c", name: "Twin" },
      task_id: "task-chat",
    });
    expect(page.data[4]).toMatchObject({
      text: "Jira: Which project?",
      sender: { type: "bot", id: "bot-c", name: "Twin" },
      task_id: "task-chat",
    });
  });

  it("does not create or scan a conversation that has no thread", async () => {
    const { access, caller, prisma } = setup();
    await expect(
      access.listBotMessages(caller, "space-team", "bot-empty", { limit: 2 }),
    ).resolves.toEqual({
      object: "list",
      data: [],
      has_more: false,
      next_cursor: null,
      latest_cursor: null,
      reset: false,
    });
    expect(prisma.message.findMany).not.toHaveBeenCalled();
  });

  it("rejects a malformed cursor before reading a conversation", async () => {
    const { access, caller } = setup();
    await expect(
      access.listBotMessages(caller, "space-team", "bot-c", { limit: 2, before: "not-a-cursor" }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
  });

  it("rejects an oversized cursor", async () => {
    const { access, caller } = setup();
    const oversized = Buffer.from(
      JSON.stringify({ v: 1, threadId: "thread-1", seq: 2_147_483_648 }),
    ).toString("base64url");
    await expect(
      access.listBotMessages(caller, "space-team", "bot-c", { limit: 2, before: oversized }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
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

  it("refuses a paused Space", async () => {
    const { access, caller } = setup(undefined, "task-sent", null, ["space-team"]);
    await expect(
      access.listBotMessages(caller, "space-team", "bot-c", { limit: 2 }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
  });

  it("refuses a Space the caller is not in", async () => {
    const { access, caller } = setup();
    await expect(
      access.listBotMessages(caller, "space-other", "bot-x", { limit: 2 }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });

  it("reads membership, pause, bot, thread and history in one repeatable-read snapshot", async () => {
    const { access, caller, prisma } = setup();
    await access.listBotMessages(caller, "space-team", "bot-c", { limit: 4 });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "RepeatableRead",
    });
  });

  it("hides a restricted bot from a member without access", async () => {
    const { access, caller } = setup(undefined, "task-sent", null, [], CHAT_MESSAGES, {
      botAccess: "selected",
      spaceRole: "member",
    });
    await expect(
      access.listBotMessages(caller, "space-team", "bot-c", { limit: 2 }),
    ).rejects.toMatchObject({ kind: "NOT_FOUND" });
  });

  it("lets the Space owner and a bot member read a restricted bot", async () => {
    const owner = setup(undefined, "task-sent", null, [], CHAT_MESSAGES, {
      botAccess: "selected",
      spaceRole: "owner",
    });
    await expect(
      owner.access.listBotMessages(owner.caller, "space-team", "bot-c", { limit: 2 }),
    ).resolves.toMatchObject({ object: "list" });

    const member = setup(undefined, "task-sent", null, [], CHAT_MESSAGES, {
      botAccess: "selected",
      spaceRole: "member",
      botMembers: ["user-1"],
    });
    await expect(
      member.access.listBotMessages(member.caller, "space-team", "bot-c", { limit: 2 }),
    ).resolves.toMatchObject({ object: "list" });
  });

  it("resets a stale cursor to the newest page after retention prunes a cached message", async () => {
    const messages = [...CHAT_MESSAGES];
    const { access, caller, setPrunedUpToSeq } = setup(undefined, "task-sent", null, [], messages);
    const first = await access.listBotMessages(caller, "space-team", "bot-c", { limit: 10 });
    const stale = first.latest_cursor!;
    messages.splice(0, 1);
    setPrunedUpToSeq(1);

    const reset = await access.listBotMessages(caller, "space-team", "bot-c", {
      limit: 10,
      after: stale,
    });
    expect(reset.reset).toBe(true);
    expect(reset.data.map((message) => message.id)).toEqual(["m2", "m4"]);
    expect(reset.next_cursor).toBeNull();
    expect(reset.latest_cursor).not.toBeNull();
    expect(
      JSON.parse(Buffer.from(reset.latest_cursor!, "base64url").toString("utf8")),
    ).toMatchObject({ kind: "event", seq: 10, prunedUpTo: 1 });
  });

  it("keeps a change cursor when retention removes every message and event", async () => {
    const messages = [...CHAT_MESSAGES];
    const { access, caller, setPrunedUpToSeq, prisma } = setup(
      undefined,
      "task-sent",
      null,
      [],
      messages,
    );
    const first = await access.listBotMessages(caller, "space-team", "bot-c", { limit: 10 });
    const stale = first.latest_cursor!;
    messages.splice(0, messages.length);
    setPrunedUpToSeq(2);
    vi.mocked(prisma.event.findFirst).mockResolvedValueOnce(null);

    const reset = await access.listBotMessages(caller, "space-team", "bot-c", {
      limit: 10,
      after: stale,
    });
    expect(reset.reset).toBe(true);
    expect(reset.data).toEqual([]);
    expect(reset.latest_cursor).not.toBeNull();
    expect(
      JSON.parse(Buffer.from(reset.latest_cursor!, "base64url").toString("utf8")),
    ).toMatchObject({ kind: "event", seq: 10, prunedUpTo: 2 });
  });

  it("advances an empty change cursor past unrelated events", async () => {
    const { access, caller, prisma } = setup();
    const stale = Buffer.from(
      JSON.stringify({ v: 1, threadId: "thread-1", seq: 10, kind: "event", prunedUpTo: null }),
    ).toString("base64url");
    vi.mocked(prisma.event.findMany).mockResolvedValueOnce([]);
    vi.mocked(prisma.event.findFirst).mockResolvedValueOnce({ seq: 20 } as never);

    const page = await access.listBotMessages(caller, "space-team", "bot-c", {
      limit: 2,
      after: stale,
    });
    expect(page.reset).toBe(false);
    expect(page.data).toEqual([]);
    expect(page.next_cursor).toBeNull();
    expect(
      JSON.parse(Buffer.from(page.latest_cursor!, "base64url").toString("utf8")),
    ).toMatchObject({ kind: "event", seq: 20, prunedUpTo: null });
  });
});
