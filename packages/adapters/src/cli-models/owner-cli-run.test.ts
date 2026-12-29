import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { parseBackgroundJob } from "@rakazo/adapter-kit";
import { BACKGROUND_HELPER_TRIGGER, HELPER_RESULT_TRIGGER } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  currentDbContext,
  routineActorVisibleWhere,
  runAsTenant,
  teamChatRunClientNonce,
} from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { messagingMessageClientNonce } from "../messaging/intake/message-nonce.js";
import { settleInboundMessage } from "../messaging/intake/settle-inbound.js";
import { pageRevisionAuthorized } from "../pages/page-revision.js";
import { ownerCliRun } from "./owner-cli-run.js";

const request = { runId: "run", botId: "bot", threadId: "thread" } as AgentRunRequest;
const run = {
  id: request.runId,
  spaceId: "space",
  botId: request.botId,
  userId: "member",
  sourceMessage: { role: "user", authorUserId: "member" },
  trigger: "user",
  routineId: "routine",
};

it.skipIf(process.platform !== "linux")(
  "denies a granted reviewer a personal CLI draft before enqueueing it",
  async () => {
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
    try {
      const cli = "antigravity-cli";
      const bot = {
        id: run.botId,
        spaceId: run.spaceId,
        archivedAt: null,
        modelProvider: cli,
        modelId: "chosen",
      };
      const page = {
        id: "page",
        userId: run.userId,
        spaceId: run.spaceId,
        visibility: "people",
        currentVersion: 1,
        bot,
      };
      const row: Parameters<typeof pageRevisionAuthorized>[1] = {
        id: "revision",
        consentSpaceId: run.spaceId,
        createdAt: new Date(0),
        requesterId: "reviewer",
        grantId: "grant",
        status: "pending",
        comment: {
          version: 1,
          section: "Intro",
          sectionOccurrence: 1,
          body: "Edit",
          resolvedAt: null,
          page,
        },
      };
      let locked: { modelProvider: string; modelId: string } | null = null;
      const db = {
        pageGrant: { findFirst: async () => ({ id: "grant" }) },
        spaceMember: {
          findFirst: async () => ({ userId: run.userId }),
          findUnique: async () => null,
        },
        spacePolicy: { findUnique: async () => locked },
        spaceSettingOverride: { findUnique: async () => null },
        userModelRoleChoice: {
          findMany: async () => [
            { role: "main", position: 0, provider: cli, modelId: "inherited" },
          ],
        },
      } as unknown as PrismaClient;
      expect(await pageRevisionAuthorized(db, row)).toBe(false);
      expect(
        await pageRevisionAuthorized(db, { ...row, requesterId: run.userId, grantId: null }),
      ).toBe(true);
      expect(await pageRevisionAuthorized(db, { ...row, status: "ready" })).toBe(true);
      Object.assign(bot, { modelProvider: null, modelId: null });
      expect(await pageRevisionAuthorized(db, row)).toBe(false);
      locked = { modelProvider: "regular", modelId: "shared" };
      expect(await pageRevisionAuthorized(db, row)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("requires a verified sender even when direct messaging records the owner as author", async () => {
  const sourceMessage = {
    ...run.sourceMessage,
    clientNonce: messagingMessageClientNonce("chat", "event"),
  };
  const origin = {
    ...run,
    status: "queued",
    modelPinned: false,
    trigger: "messaging",
    threadId: request.threadId,
    sourceMessage,
  };
  const db = { run: { findFirst: async () => origin } } as unknown as PrismaClient;
  expect(await ownerCliRun(db, request, run.userId)).toBe(true);
  sourceMessage.clientNonce = "messaging:chat:event";
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  sourceMessage.clientNonce = messagingMessageClientNonce("chat", "event", true);
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
});

it.each([
  { proof: {}, allowed: false },
  { proof: { senderUnverified: true }, allowed: false },
  { proof: { senderVerified: true }, allowed: true },
])(
  "checks owner CLI access on first delivery of a settle job with sender proof $proof",
  async ({ proof, allowed }) => {
    const identity = { id: "identity", spaceId: run.spaceId, botId: run.botId, userId: run.userId };
    const sendUserMessage = vi.fn().mockResolvedValue({ runId: null });
    const prisma = {
      messagingIdentity: { findUnique: async () => identity },
      user: { findUnique: async () => ({ deactivatedAt: null }) },
      thread: {
        findFirst: async () => ({ id: request.threadId, bot: { conversationMode: "shared" } }),
      },
      artifact: { findMany: async () => [] },
      message: { findFirst: async () => null },
      messagingOutbound: { findFirst: async () => null },
      $transaction: async (work: (tx: object) => Promise<void>) => work({}),
    } as unknown as PrismaClient;
    const job = parseBackgroundJob("messaging.inbound_settle", {
      identityId: identity.id,
      spaceId: identity.spaceId,
      botId: identity.botId,
      provider: "chat",
      handle: "event",
      receivedAt: 1,
      text: "hello",
      attachments: [],
      ...proof,
    });
    if (job.name !== "messaging.inbound_settle") throw new Error("Unexpected job");
    await settleInboundMessage(
      {
        prisma,
        events: { sendUserMessage },
        jobs: { enqueue: vi.fn(), releaseFollowersIn: vi.fn() },
        delivery: { record: vi.fn() },
      },
      job.payload,
    );
    expect(sendUserMessage).toHaveBeenCalledOnce();
    const { clientNonce, trigger, threadId } = sendUserMessage.mock.calls[0]![0];
    const origin = {
      ...run,
      status: "queued",
      modelPinned: false,
      trigger,
      threadId,
      sourceMessage: { ...run.sourceMessage, clientNonce },
    };
    const db = { run: { findFirst: async () => origin } } as unknown as PrismaClient;
    expect(await ownerCliRun(db, request, run.userId)).toBe(allowed);
  },
);

it("authorizes only a verified owner team-chat batch linked to this run", async () => {
  const provider = "team";
  const origin = {
    ...run,
    threadId: request.threadId,
    thread: { externalConversationId: "conversation" },
    trigger: "messaging",
    sourceMessage: {
      role: "user",
      authorUserId: null,
      threadId: request.threadId,
      clientNonce: teamChatRunClientNonce(provider, "event"),
    },
  };
  const conversation = {
    provider,
    workspaceId: "workspace",
    userId: run.userId,
    botId: run.botId,
    spaceId: run.spaceId,
  };
  const waking = {
    id: "waking",
    runId: run.id,
    senderId: "owner",
    senderIsBot: false,
    batchContext: JSON.stringify({ messageIds: ["earlier"] }),
  };
  const earlier = { senderId: "owner", senderIsBot: false };
  const db = {
    run: { findFirst: async () => origin },
    externalConversation: { findUnique: async () => conversation },
    externalMessage: { findUnique: async () => waking, findMany: async () => [earlier] },
    messagingInstallation: {
      findUnique: async () => ({ ownerAddress: "owner", userId: run.userId, botId: run.botId }),
    },
    messagingIdentity: { findMany: async () => [] },
  } as unknown as PrismaClient;
  const allowed = () => ownerCliRun(db, request, run.userId);
  expect(await allowed()).toBe(true);
  earlier.senderId = "teammate";
  expect(await allowed()).toBe(false);
  earlier.senderId = "owner";
  waking.senderIsBot = true;
  expect(await allowed()).toBe(false);
  waking.senderIsBot = false;
  waking.runId = "unrelated";
  expect(await allowed()).toBe(false);
  waking.runId = run.id;
  conversation.userId = "someone-else";
  expect(await allowed()).toBe(false);
  conversation.userId = run.userId;
  origin.sourceMessage.clientNonce = "manual";
  expect(await allowed()).toBe(false);
});

it("does not treat a shared bot's daily check-in flag as owner authorization", async () => {
  const origin = {
    ...run,
    trigger: "routine",
    routineId: null,
    sourceMessage: null,
    clientNonce: "strategic-initiative:bot:123",
    status: "running",
    threadId: request.threadId,
  };
  const db = {
    run: { findFirst: async () => origin },
    bot: { findFirst: async () => ({ id: run.botId, userId: run.userId, dailyCheckIns: true }) },
  } as unknown as PrismaClient;
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
});

it("follows an in-group handoff back to the member who authorized its source", async () => {
  const source = {
    ...run,
    id: "source",
    botId: "sender",
    threadId: request.threadId,
    status: "running",
  };
  const next = {
    ...run,
    threadId: request.threadId,
    trigger: "follow_up",
    sourceMessageId: "handoff",
    sourceMessage: { role: "bot", authorUserId: null },
  };
  const block = {
    kind: "handoff",
    fromBotId: source.botId,
    toBotId: next.botId,
    text: "Continue",
    hop: 1,
  };
  const message = {
    botId: source.botId,
    runId: source.id,
    clientNonce: "group-handoff:source",
    blocks: [block],
  };
  const find = vi.fn();
  const read = vi.fn().mockResolvedValue(message);
  const db = { run: { findFirst: find }, message: { findFirst: read } } as unknown as PrismaClient;
  find.mockResolvedValueOnce(next).mockResolvedValueOnce(source);
  expect(await ownerCliRun(db, request, run.userId)).toBe(true);
  expect(find).toHaveBeenLastCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        id: source.id,
        userId: run.userId,
        botId: source.botId,
        spaceId: next.spaceId,
        threadId: next.threadId,
        status: { in: expect.arrayContaining(["running", "completed"]) },
      }),
    }),
  );
  for (const invalid of [
    null,
    next,
    { ...source, trigger: "webhook" },
    { ...source, userId: "other" },
    { ...source, sourceMessage: { role: "user", authorUserId: "other" } },
  ]) {
    find.mockResolvedValueOnce(next).mockResolvedValueOnce(invalid);
    expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  }
  for (const invalid of [
    null,
    { ...message, runId: null },
    { ...message, clientNonce: "other" },
    { ...message, blocks: [{ ...block, toBotId: "other" }] },
    { ...message, blocks: [{ ...block, fromBotId: "other" }] },
  ]) {
    read.mockResolvedValueOnce(invalid);
    find.mockResolvedValueOnce(next).mockResolvedValue(source);
    expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  }
});

it("requires a private source and a live destination for direct-to-group handoffs", async () => {
  const source = {
    ...run,
    id: "direct",
    botId: "sender",
    threadId: "private",
    status: "completed",
  };
  const next = {
    ...run,
    threadId: request.threadId,
    trigger: "follow_up",
    delegatedFromRunId: source.id,
    sourceMessageId: "handoff",
    sourceMessage: { role: "bot", authorUserId: null },
  };
  const message = {
    botId: source.botId,
    runId: null,
    clientNonce: "group-handoff:delivery",
    blocks: [
      { kind: "handoff", fromBotId: source.botId, toBotId: next.botId, text: "Continue", hop: 1 },
    ],
  };
  const destination = vi.fn().mockResolvedValue({ id: next.threadId });
  const find = vi.fn();
  const db = {
    run: { findFirst: find },
    message: { findFirst: async () => message },
    thread: { findFirst: destination },
  } as unknown as PrismaClient;
  for (const [sender, allowed] of [
    [source, true],
    [{ ...source, trigger: "webhook" }, false],
    [{ ...source, userId: "other" }, false],
    [null, false],
  ] as const) {
    find.mockResolvedValueOnce(next).mockResolvedValueOnce(sender);
    expect(await ownerCliRun(db, request, run.userId)).toBe(allowed);
  }
  for (const [status, allowed] of [
    ["waiting_input", true],
    ["waiting_takeover", true],
    ["queued", true],
    ["leased", true],
    ["failed", false],
    ["cancelled", false],
  ] as const) {
    find
      .mockResolvedValueOnce(next)
      .mockImplementationOnce(async ({ where }) =>
        where.status.in.includes(status) ? { ...source, status } : null,
      );
    expect(await ownerCliRun(db, request, run.userId), status).toBe(allowed);
  }
  destination.mockResolvedValueOnce(null);
  find.mockResolvedValueOnce(next).mockResolvedValueOnce(source);
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
});

it("authorizes unread schedule handovers only through the matching completed run", async () => {
  const requeued = {
    ...run,
    trigger: "routine",
    routineId: null,
    sourceMessageId: "handover",
    threadId: request.threadId,
    status: "running",
    clientNonce: null,
  };
  const original = {
    ...requeued,
    id: "scheduled",
    status: "completed",
    clientNonce: "routine-once:fixture",
  };
  const find = vi.fn().mockResolvedValueOnce(requeued).mockResolvedValueOnce(original);
  const db = { run: { findFirst: find } } as unknown as PrismaClient;
  expect(await ownerCliRun(db, request, run.userId)).toBe(true);
  expect(find).toHaveBeenLastCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        sourceMessageId: "handover",
        userId: run.userId,
        botId: run.botId,
        spaceId: run.spaceId,
        threadId: request.threadId,
        trigger: "routine",
        status: "completed",
      }),
    }),
  );
  for (const source of [null, { ...original, clientNonce: "strategic-initiative:bot:123" }]) {
    find.mockResolvedValueOnce(requeued).mockResolvedValueOnce(source);
    expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  }
});

it("allows only a member's own explicit run of a still-visible shared routine", async () => {
  const find = vi.fn();
  const visible = vi.fn(({ where }) =>
    where.userId === undefined && where.OR ? { id: run.routineId } : null,
  );
  const db = {
    run: { findFirst: find },
    routine: { findFirst: visible },
  } as unknown as PrismaClient;
  const manual = {
    ...run,
    trigger: "routine",
    sourceMessage: null,
    clientNonce: "routine-run:member:now",
  };
  find.mockResolvedValue(manual);
  expect(await ownerCliRun(db, request, run.userId)).toBe(true);
  expect(visible).toHaveBeenCalledWith({
    where: {
      id: run.routineId,
      spaceId: run.spaceId,
      botId: run.botId,
      ...routineActorVisibleWhere(run.userId),
    },
    select: { id: true },
  });
  visible.mockReturnValueOnce(null);
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  expect(await ownerCliRun(db, request, "other")).toBe(false);
  for (const clientNonce of [
    null,
    "routine-timer:routine:now",
    "routine-run:other:now",
    "routine-run:member2:now",
  ]) {
    find.mockResolvedValue({ ...manual, clientNonce });
    expect(await ownerCliRun(db, request, run.userId)).toBe(false);
    expect(visible).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: run.userId }),
      }),
    );
  }
});

it("rechecks the routine and its owner, and rejects delegation without an origin", async () => {
  const findRun = vi.fn().mockResolvedValue({ ...run, trigger: "routine" });
  const findRoutine = vi.fn().mockResolvedValueOnce({ id: run.routineId }).mockResolvedValue(null);
  const db = {
    run: { findFirst: findRun },
    routine: { findFirst: findRoutine },
  } as unknown as PrismaClient;
  expect(await ownerCliRun(db, request, run.userId)).toBe(true);
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  findRun.mockResolvedValue({
    ...run,
    trigger: BACKGROUND_HELPER_TRIGGER,
    delegatedFromRunId: null,
  });
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  for (const trigger of ["messaging", "reaction"]) {
    findRun.mockResolvedValue({ ...run, trigger });
    expect(await ownerCliRun(db, request, run.userId)).toBe(true);
    findRun.mockResolvedValue({
      ...run,
      trigger,
      sourceMessage: { role: "user", authorUserId: "other" },
    });
    expect(await ownerCliRun(db, request, run.userId)).toBe(false);
    findRun.mockResolvedValue({ ...run, trigger, sourceMessage: null });
    expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  }
  findRun.mockResolvedValue({
    ...run,
    trigger: "follow_up",
    sourceMessage: { role: "bot", authorUserId: null },
  });
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  for (const trigger of ["created", "skill"]) {
    findRun.mockResolvedValue({ ...run, trigger, sourceMessage: null });
    expect(await ownerCliRun(db, request, run.userId)).toBe(true);
  }
  findRun.mockResolvedValue({ ...run, trigger: "call_end", sourceMessage: null });
  expect(await ownerCliRun(db, request, run.userId)).toBe(true);
  findRun.mockResolvedValue({
    ...run,
    trigger: "call_end",
    sourceMessage: { authorUserId: "other" },
  });
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
});

it("allows a cross-bot cloud reply only on the member's recorded operator connection", async () => {
  const wake = {
    ...run,
    threadId: request.threadId,
    trigger: "cloud_agent",
    delegatedFromRunId: "reply",
    clientNonce: "cloud-agent-wake-run:agent:1",
  };
  const reply = { ...run, id: "reply", botId: "another", threadId: "other" };
  const agent = {
    id: "agent",
    providerKey: "deployment",
    botId: run.botId,
    threadId: request.threadId,
    userId: run.userId,
    spaceId: run.spaceId,
    wakeGeneration: 1,
  };
  const db = {
    run: {
      findFirst: async ({
        where,
      }: {
        where: { id: string; botId?: string; threadId?: string; userId: string; spaceId?: string };
      }) =>
        [wake, reply].find(
          (row) =>
            row.id === where.id &&
            row.userId === where.userId &&
            (!where.spaceId || row.spaceId === where.spaceId) &&
            (!where.botId || row.botId === where.botId) &&
            (!where.threadId || row.threadId === where.threadId),
        ) ?? null,
    },
    cloudAgent: { findUnique: async () => agent },
  } as unknown as PrismaClient;
  expect(await ownerCliRun(db, request, run.userId)).toBe(true);
  agent.providerKey = "mcp:fixture";
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  agent.providerKey = "deployment";
  for (const field of ["spaceId", "botId", "userId", "threadId"] as const) {
    const value = agent[field];
    agent[field] = "different";
    expect(await ownerCliRun(db, request, run.userId)).toBe(false);
    agent[field] = value;
  }
  agent.wakeGeneration = 0;
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  agent.wakeGeneration = 1;
  reply.userId = "different";
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  reply.userId = run.userId;
  reply.spaceId = "different";
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
});

it("checks a cloud agent reply against its recorded parent even across chats", async () => {
  const wake = {
    ...run,
    trigger: "cloud_agent",
    threadId: request.threadId,
    delegatedFromRunId: "reply",
    clientNonce: "cloud-agent-wake-run:agent:1",
  };
  const reply = { ...run, id: "reply", threadId: "other-chat" };
  const find = vi.fn(async ({ where }) => {
    if (where.id === wake.id) return wake;
    if (where.id !== reply.id || (where.threadId && where.threadId !== reply.threadId)) return null;
    return reply;
  });
  const db = { run: { findFirst: find } } as unknown as PrismaClient;
  expect(await ownerCliRun(db, request, run.userId)).toBe(true);
  expect(await ownerCliRun(db, request, "other")).toBe(false);
  for (const trigger of ["media", "phone_call", "purchase"]) {
    find.mockResolvedValueOnce({ ...wake, trigger });
    expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  }
});

it.each(["media", "cloud_agent", "purchase", "phone_call"])(
  "follows only a verified %s completion origin",
  async (trigger) => {
    const wake = { ...run, trigger, threadId: request.threadId, delegatedFromRunId: "launch" };
    const launch = { ...run, id: "launch" };
    const find = vi.fn().mockResolvedValueOnce(wake).mockResolvedValueOnce(launch);
    const db = { run: { findFirst: find } } as unknown as PrismaClient;
    expect(await ownerCliRun(db, request, run.userId)).toBe(true);
    for (const invalid of [
      null,
      wake,
      { ...launch, userId: "other" },
      { ...launch, trigger: "messaging", sourceMessage: null },
    ]) {
      find.mockResolvedValueOnce(wake).mockResolvedValueOnce(invalid);
      expect(await ownerCliRun(db, request, run.userId)).toBe(false);
    }
    find.mockResolvedValueOnce({ ...wake, delegatedFromRunId: null });
    expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  },
);

it("binds compaction and page revisions to the member who requested them", async () => {
  const thread = vi.fn().mockResolvedValue({ id: request.threadId });
  const revision = vi.fn(async ({ where }) =>
    currentDbContext()?.kind === "system" && where.requesterId === run.userId
      ? { id: "revision" }
      : null,
  );
  const db = {
    run: {
      findFirst: vi
        .fn()
        .mockResolvedValueOnce(run)
        .mockResolvedValueOnce({ ...run, trigger: "webhook" }),
    },
    thread: { findFirst: thread },
    pageRevisionRequest: { findFirst: revision },
  } as unknown as PrismaClient;
  const compact = {
    ...request,
    auxiliaryResource: {
      kind: "compaction" as const,
      sourceRunId: "source",
      requesterId: run.userId,
      spaceId: run.spaceId,
    },
  };
  expect(await ownerCliRun(db, compact, "other")).toBe(false);
  expect(thread).not.toHaveBeenCalled();
  expect(await ownerCliRun(db, compact, run.userId)).toBe(true);
  expect(thread).toHaveBeenCalledWith({
    where: expect.objectContaining({
      OR: expect.arrayContaining([
        {
          botId: null,
          memberBotId: null,
          memberUserId: run.userId,
          sideChatOfMessage: {
            thread: {
              spaceId: run.spaceId,
              OR: [
                { botId: run.botId, memberUserId: null },
                { memberBotId: run.botId, memberUserId: run.userId },
              ],
            },
          },
        },
      ]),
    }),
    select: { id: true },
  });
  expect(await ownerCliRun(db, compact, run.userId)).toBe(false);
  expect(
    await ownerCliRun(
      db,
      { ...compact, auxiliaryResource: { ...compact.auxiliaryResource, sourceRunId: undefined } },
      run.userId,
    ),
  ).toBe(false);
  const page = {
    ...request,
    auxiliaryResource: { kind: "pageRevision" as const, requestId: "revision" },
  };
  await runAsTenant(run, async () => {
    expect(await ownerCliRun(db, page, run.userId)).toBe(true);
    expect(currentDbContext()?.kind).toBe("tenant");
    expect(await ownerCliRun(db, page, "other")).toBe(false);
    expect(revision).toHaveBeenCalledOnce();
    expect(revision).toHaveBeenCalledWith({
      where: {
        id: "revision",
        status: "pending",
        requesterId: run.userId,
        comment: {
          page: {
            userId: run.userId,
            botId: run.botId,
            spaceId: run.spaceId,
            space: { memberships: { some: { userId: run.userId } } },
          },
        },
      },
      select: { id: true },
    });
    revision.mockResolvedValueOnce(null);
    expect(await ownerCliRun(db, page, run.userId)).toBe(false);
  });
});

it("requires a child bot's parent and a member-authorized turn for a spawn", async () => {
  const spawn = { ...run, trigger: "spawn", delegatedFromRunId: "launch" };
  const parent = { ...run, botId: "parent", id: "launch", threadId: "parent-thread" };
  const find = vi.fn();
  const bot = vi.fn().mockResolvedValue({ parentBotId: parent.botId });
  const db = { run: { findFirst: find }, bot: { findFirst: bot } } as unknown as PrismaClient;
  for (const origin of [
    parent,
    null,
    { ...parent, trigger: "webhook" },
    { ...parent, userId: "other" },
  ]) {
    find.mockResolvedValueOnce(spawn).mockResolvedValueOnce(origin);
    expect(await ownerCliRun(db, request, run.userId)).toBe(origin === parent);
  }
  bot.mockResolvedValue(null);
  find.mockResolvedValueOnce(spawn).mockResolvedValueOnce(parent);
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
});

it.each(["speechSummary", "meeting"] as const)(
  "authorizes %s only for the requesting member and an available bot",
  async (kind) => {
    const summary = {
      ...request,
      auxiliaryResource: {
        kind,
        requesterId: run.userId,
        spaceId: run.spaceId,
      },
    };
    const bot = vi.fn().mockResolvedValue({ id: request.botId });
    const db = { bot: { findFirst: bot } } as unknown as PrismaClient;
    expect(await ownerCliRun(db, summary, "other")).toBe(false);
    expect(await ownerCliRun(db, summary, run.userId)).toBe(true);
    bot.mockResolvedValue(null);
    expect(await ownerCliRun(db, summary, run.userId)).toBe(false);
  },
);

it("checks the completed manual source of a deleted routine before compacting", async () => {
  const source = {
    ...run,
    trigger: "routine",
    routineId: null,
    status: "completed",
    clientNonce: "routine-run:member:now",
  };
  const compact = {
    ...request,
    runId: "summary",
    auxiliaryResource: {
      kind: "compaction" as const,
      requesterId: run.userId,
      spaceId: run.spaceId,
      sourceRunId: source.id,
    },
  };
  const find = vi.fn();
  const db = {
    thread: { findFirst: async () => ({ id: request.threadId }) },
    run: { findFirst: find },
  } as unknown as PrismaClient;
  for (const row of [
    source,
    { ...source, status: "failed" },
    { ...source, userId: "other" },
    { ...source, clientNonce: "routine-run:other:now" },
    { ...source, clientNonce: "daily:fixture" },
  ]) {
    find.mockResolvedValue(row);
    expect(await ownerCliRun(db, compact, run.userId)).toBe(row === source);
  }
  find.mockResolvedValue(source);
  expect(await ownerCliRun(db, request, run.userId)).toBe(false);
});

it("checks the original scheduler run before a retired routine retry can authorize a completion", async () => {
  const wake = { ...run, trigger: "media", delegatedFromRunId: "retry" };
  const retry = {
    ...run,
    id: "retry",
    threadId: request.threadId,
    trigger: "routine",
    routineId: null,
    status: "completed",
    clientNonce: null,
    retryOfRunId: "first",
  };
  const first = {
    ...retry,
    id: "first",
    status: "failed",
    retryOfRunId: null,
    clientNonce: "routine-once:fixture",
  };
  for (const source of [
    first,
    { ...first, clientNonce: "routine-run:member:manual" },
    { ...first, userId: "other" },
    { ...first, threadId: "other" },
    { ...first, botId: "other" },
    { ...first, spaceId: "other" },
    { ...first, trigger: "webhook" },
    { ...first, status: "cancelled" },
    { ...first, retryOfRunId: "nested" },
    { ...first, id: "unrelated" },
    null,
  ]) {
    const find = vi
      .fn()
      .mockResolvedValueOnce(wake)
      .mockResolvedValueOnce(retry)
      .mockImplementationOnce(async ({ where }) =>
        source &&
        Object.entries(where).every(([key, value]) => source[key as keyof typeof source] === value)
          ? source
          : null,
      );
    const db = { run: { findFirst: find } } as unknown as PrismaClient;
    expect(await ownerCliRun(db, request, run.userId)).toBe(source === first);
  }
});

it.each(["routine-once", "routine-timer", "routine-watch"])(
  "keeps a completed %s authority only for its continuation",
  async (prefix) => {
    const wake = { ...run, trigger: "media", delegatedFromRunId: "launch" };
    const once = {
      ...run,
      id: "launch",
      trigger: "routine",
      routineId: null,
      status: "completed",
      clientNonce: `${prefix}:fixture:2026-01-01T00:00:00Z`,
    };
    const find = vi.fn();
    const db = { run: { findFirst: find } } as unknown as PrismaClient;
    for (const source of [
      once,
      { ...once, status: "failed" },
      { ...once, clientNonce: null },
      { ...once, userId: "other" },
    ]) {
      find.mockResolvedValueOnce(wake).mockResolvedValueOnce(source);
      expect(await ownerCliRun(db, request, run.userId)).toBe(source === once);
    }
    find.mockResolvedValueOnce({ ...once, id: request.runId });
    expect(await ownerCliRun(db, request, run.userId)).toBe(false);
  },
);
it.each([true, false])(
  "recognizes a cancelled source only after a typed reply (%s)",
  async (typed) => {
    const wake = { ...run, trigger: "cloud_agent", delegatedFromRunId: "launch" };
    const find = vi
      .fn()
      .mockResolvedValueOnce(wake)
      .mockResolvedValueOnce({
        ...run,
        id: "launch",
        threadId: request.threadId,
        status: "cancelled",
      });
    const db = {
      run: { findFirst: find },
      message: {
        findMany: async () => [
          {
            id: "ask",
            blocks: [
              {
                kind: "ask",
                status: "answered",
                ...(typed ? { answerMessageId: "answer" } : { answer: "deny" }),
              },
            ],
          },
        ],
      },
    } as unknown as PrismaClient;
    expect(await ownerCliRun(db, request, run.userId)).toBe(typed);
  },
);

it("resumes the owner's request only for a linked answer from the requested peer", async () => {
  const wake = {
    ...run,
    threadId: request.threadId,
    trigger: "bot_message",
    sourceMessageId: "in",
  };
  const reply = {
    kind: "bot_message_received",
    fromBotId: "peer",
    fromBotName: "Peer",
    text: "Done",
    intent: "result",
    returnToMessageId: "echo",
  };
  const sent = {
    kind: "bot_message_sent",
    toBotId: "peer",
    toBotName: "Peer",
    text: "Review",
    intent: "request",
  };
  const receipt = { replyToMessageId: "out" as string | null, blocks: [reply] };
  const original = { ...run, id: "original" };
  const parent = {
    ...run,
    id: "parent",
    threadId: request.threadId,
    status: "completed",
    trigger: HELPER_RESULT_TRIGGER,
    delegatedFromRunId: original.id,
  };
  const db = {
    run: {
      findFirst: async ({ where }: { where: typeof parent }) =>
        where.id === original.id
          ? original
          : where.id === wake.id
            ? wake
            : where.id === parent.id &&
                where.userId === parent.userId &&
                where.threadId === parent.threadId &&
                where.botId === parent.botId &&
                where.spaceId === parent.spaceId
              ? parent
              : null,
    },
    message: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        where.id === "in"
          ? receipt
          : where.id === "out"
            ? { runId: parent.id, blocks: [sent] }
            : null,
    },
  } as unknown as PrismaClient;
  const allowed = () => ownerCliRun(db, request, run.userId);
  expect(await allowed()).toBe(true);
  parent.userId = "other";
  expect(await allowed()).toBe(false);
  parent.userId = run.userId;
  original.sourceMessage = { role: "user", authorUserId: "other" };
  expect(await allowed()).toBe(false);
  original.sourceMessage = run.sourceMessage;
  reply.fromBotId = "stranger";
  expect(await allowed()).toBe(false);
  reply.fromBotId = "peer";
  reply.intent = "request";
  expect(await allowed()).toBe(false);
  reply.intent = "result";
  receipt.replyToMessageId = null;
  expect(await allowed()).toBe(false);
});
