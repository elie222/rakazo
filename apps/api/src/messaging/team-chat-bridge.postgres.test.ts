import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type {
  BackgroundJob,
  MessagingInboundMessage,
  MessagingSurface,
  TeamChatInboundMessage,
} from "@rakazo/adapter-kit";
import { teamChatEngageJobKey } from "@rakazo/adapter-kit";
import {
  GraphileJobPublisher,
  MessagingDelivery,
  TeamChat,
  teamChatMirrorLeaseKey,
} from "@rakazo/adapters";
import { deferred as held } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  contentEncryptionOf,
  createDb,
  createPool,
  createRepos,
  heldLeases,
  OUTBOUND_KEY_SCOPE,
  provisionMessagingIdentity,
  runAsSystem,
  sendUserMessage as sendUserMessageTo,
} from "@rakazo/db";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { storeInboundAttachment } from "../content/artifacts.js";
import { wakeMessageRoutines } from "./messaging-routine-wakes.js";
import { startMessagingRuntime } from "./messaging-runtime.js";
import { TeamChatBridge } from "./team-chat-bridge.js";

const databaseUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const describePostgres =
  process.env.VERIFY_DATABASE && databaseUrl && ownerUrl ? describe : describe.skip;

describePostgres("team chat engagement through Graphile jobs (PostgreSQL)", () => {
  let db: ReturnType<typeof createDb>;
  let owner: ReturnType<typeof createPool>;
  let system: PrismaClient;
  let graphile: GraphileJobPublisher;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  const address = `teamchat-${randomUUID()}@example.test`;
  /** Run continuations this process started; the rest go to Graphile. */
  const continued: string[] = [];
  const linked: (typeof identity)[] = [];

  beforeAll(async () => {
    db = createDb(databaseUrl!, { encryptContent: true });
    owner = createPool(ownerUrl!);
    system = asSystem(db.prisma);
    await runAsSystem("activate messaging encryption", () =>
      contentEncryptionOf(db.prisma)!.ring.current(OUTBOUND_KEY_SCOPE),
    );
    graphile = new GraphileJobPublisher(db.pool);
    identity = await runAsSystem("teamchat fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider: "email", address }),
    );
  });

  afterAll(async () => {
    for (const person of identity ? [identity, ...linked] : []) {
      await system.messagingIdentity.deleteMany({ where: { userId: person.userId } });
      await system.organization.deleteMany({ where: { id: person.spaceId } });
      await system.user.deleteMany({ where: { id: person.userId } });
    }
    await graphile?.close();
    await owner?.end();
    await db?.prisma.$disconnect();
    await db?.pool.end();
  });

  /** Someone whose messages may start routines: a person linked in that chat app. */
  async function linkPerson(provider: string) {
    const address = `person-${randomUUID()}`;
    const person = await runAsSystem("teamchat fixture", () =>
      provisionMessagingIdentity(db.prisma, { provider, address }),
    );
    linked.push(person);
    return { address, userId: person.userId };
  }

  const jobs = {
    enqueue: async (job: BackgroundJob) => {
      if (job.name === "run.continue") continued.push(job.payload.runId);
      else await graphile.enqueue(job);
    },
    enqueueIn: (...args: Parameters<GraphileJobPublisher["enqueueIn"]>) =>
      graphile.enqueueIn(...args),
    cancelIn: (...args: Parameters<GraphileJobPublisher["cancelIn"]>) => graphile.cancelIn(...args),
    cancel: (key: string) => graphile.cancel(key),
  };
  const events = {
    sendUserMessage: (input: Parameters<typeof sendUserMessageTo>[1]) =>
      sendUserMessageTo(system, input),
    notify: vi.fn(async () => undefined),
  };

  function teamChat(
    judge?: ConstructorParameters<typeof TeamChat>[0]["judge"],
    eventJudge?: ConstructorParameters<typeof TeamChat>[0]["eventJudge"],
  ) {
    return new TeamChat({
      prisma: system,
      events,
      jobs,
      judge,
      eventJudge,
      ambientDebounceMs: 0,
      isInstallationActive: async () => true,
    });
  }

  function bridge(
    chat = teamChat(),
    storeAttachment?: ConstructorParameters<typeof TeamChatBridge>[0]["storeAttachment"],
    fetchThreadHistory?: ConstructorParameters<typeof TeamChatBridge>[0]["fetchThreadHistory"],
  ) {
    return new TeamChatBridge({
      prisma: system,
      teamChat: chat,
      jobs,
      storeAttachment,
      fetchThreadHistory,
      providerId: "slack",
      botId: identity.botId,
    });
  }

  function message(overrides: Partial<TeamChatInboundMessage> = {}): TeamChatInboundMessage {
    return {
      eventId: `Ev-${randomUUID()}`,
      workspaceId: "T-1",
      kind: "mention",
      conversationKey: `channel:C-${identity.botId}`,
      conversationId: "slack:C-1",
      replyThreadId: null,
      senderId: "U-1",
      senderName: "Ada",
      content: "Can you look at the release?",
      ...overrides,
    };
  }

  async function job(key: string) {
    const { rows } = await owner.query<{ run_at: Date; queue_name: string | null }>(
      `select jobs.run_at, queues.queue_name
       from graphile_worker._private_jobs as jobs
       left join graphile_worker._private_job_queues as queues on queues.id = jobs.job_queue_id
       where jobs.key = $1`,
      [key],
    );
    return rows[0];
  }

  function row(id: string) {
    return system.externalMessage.findUniqueOrThrow({ where: { id } });
  }

  async function nextSeq(threadId: string) {
    const thread = await system.thread.update({
      where: { id: threadId },
      data: { nextMessageSeq: { increment: 1 } },
      select: { nextMessageSeq: true },
    });
    return thread.nextMessageSeq;
  }

  async function reply(threadId: string, runId: string, text: string) {
    return system.message.create({
      data: {
        threadId,
        seq: await nextSeq(threadId),
        role: "bot",
        botId: identity.botId,
        runId,
        blocks: [{ kind: "text", text }],
      },
    });
  }

  /** Delivery whose provider records each post. */
  function replies() {
    const sent: Array<{ threadId: string; body: string }> = [];
    const messaging = {
      platforms: () => [],
      sendToThread: vi.fn(async (request: { threadId: string; body: string }) => {
        sent.push({ threadId: request.threadId, body: request.body });
        return { handle: `1700.${sent.length + 1}` };
      }),
    } as unknown as MessagingSurface;
    const delivery = () =>
      new MessagingDelivery({
        prisma: system,
        messaging,
        events,
        jobs,
        artifacts: { get: vi.fn() },
      });
    return { delivery, sent };
  }

  it("starts a mention's run in the process that receives it and removes its backup job", async () => {
    const received = await runAsSystem("teamchat mention", () => bridge().receive(message()));
    const recorded = await row(received.externalMessageId);
    expect({
      status: recorded.status,
      continued: continued.includes(recorded.runId!),
      transcript: Boolean(recorded.threadMessageId),
      backup: await job(teamChatEngageJobKey(recorded.id)),
    }).toEqual({ status: "running", continued: true, transcript: true, backup: undefined });
  });

  it("seals both the live mention and the earlier messages it brings in", async () => {
    const conversationKey = `channel:history-${randomUUID()}`;
    const earlier = message({ conversationKey, kind: "ambient", content: "Earlier release notes" });
    const live = message({ conversationKey, replyThreadId: earlier.eventId });
    const received = await runAsSystem("teamchat history", () =>
      bridge(teamChat(), undefined, async () => [earlier]).receive(live),
    );
    const current = await row(received.externalMessageId);
    expect(current.content).toBe(live.content);
    const history = await system.externalMessage.findFirstOrThrow({
      where: {
        externalConversationId: current.externalConversationId,
        providerEventId: earlier.eventId,
      },
    });
    expect(history).toMatchObject({ content: earlier.content, engagementReason: "thread_history" });
    expect(history.threadMessageId).toBeTruthy();
    const stored = await owner.query(
      'SELECT content FROM external_messages WHERE "externalConversationId" = $1',
      [current.externalConversationId],
    );
    expect(stored.rows).toHaveLength(2);
    for (const record of stored.rows) expect(record.content).toMatch(/^rkz1:/);
  });

  it("keeps a Business chat's file to its person and a channel's shared", async () => {
    const artifacts = { put: async () => ({ id: randomUUID() }), remove: async () => undefined };
    const chat = bridge(teamChat(), ({ spaceId, userId, ...input }) =>
      storeInboundAttachment(
        { prisma: system, artifacts: artifacts as never },
        { spaceId, userId },
        input,
      ),
    );
    const savedFor = async (workspaceId: string) => {
      const name = `${randomUUID()}.txt`;
      const file = {
        name,
        mimeType: "text/plain",
        fetch: async () => new TextEncoder().encode("x"),
      };
      await chat.receive(
        message({ workspaceId, conversationKey: `c-${randomUUID()}`, attachments: [file] }),
      );
      return (await system.artifact.findFirstOrThrow({ where: { name } })).memberUserId;
    };
    expect(await savedFor(`biz:conn-1:${identity.botId}`)).toBe(identity.userId);
    expect(await savedFor("T-1")).toBeNull();
  });

  it("schedules the end of routine routing as a job that hands the message to the agent", async () => {
    const before = Date.now();
    const deferred = await runAsSystem("teamchat routing", () =>
      bridge().receive(message(), { defer: true }),
    );
    expect(deferred.deferred).toBe(true);
    const expiry = await job(teamChatEngageJobKey(deferred.externalMessageId));
    expect(expiry!.run_at.getTime()).toBeGreaterThanOrEqual(before + 2 * 60_000 - 1_000);

    // The process routing it stopped; the job fires when routing's time is up.
    await teamChat().engageJob(deferred.externalMessageId);
    const answered = await row(deferred.externalMessageId);
    expect({ status: answered.status, run: Boolean(answered.runId) }).toEqual({
      status: "running",
      run: true,
    });
    expect(await job(teamChatEngageJobKey(deferred.externalMessageId))).toBeUndefined();
  });

  it("lets only one of a routine wake and the agent answer a deferred message", async () => {
    const routine = await system.routine.create({
      data: {
        spaceId: identity.spaceId,
        botId: identity.botId,
        userId: identity.userId,
        name: "Release desk",
        prompt: "Handle release requests.",
        crons: [],
        active: true,
        subscriptions: [{ kind: "chat", provider: "slack" }],
      },
    });
    try {
      for (let round = 0; round < 3; round += 1) {
        const inbound = message();
        const deferred = await runAsSystem("teamchat routing", () =>
          bridge().receive(inbound, { defer: true }),
        );
        const event = {
          type: "message",
          provider: "slack",
          handle: inbound.eventId,
          threadId: inbound.conversationId,
          isDirect: false,
          from: inbound.senderId,
          fromLabel: inbound.senderName,
          channelName: null,
          participants: [],
          content: inbound.content,
          mediaUrl: null,
        } satisfies MessagingInboundMessage;
        // Routing races the job that fires when its time is up.
        await runAsSystem("teamchat race", () =>
          Promise.all([
            wakeMessageRoutines({ prisma: system, events, jobs }, deferred, event, {
              deliveryProvider: "slack",
              externalMessageId: deferred.externalMessageId,
            }),
            teamChat().engageJob(deferred.externalMessageId),
          ]),
        );
        const settled = await row(deferred.externalMessageId);
        const wakes = await system.message.count({
          where: {
            threadId: deferred.threadId,
            blocks: { array_contains: [{ kind: "delivery" }] },
          },
        });
        const agentRuns = settled.runId ? 1 : 0;
        expect({ answers: agentRuns + (settled.status === "ignored" ? 1 : 0) }).toEqual({
          answers: 1,
        });
        expect(settled.status === "ignored" ? wakes > 0 : true).toBe(true);
      }
    } finally {
      await system.routine.delete({ where: { id: routine.id } });
    }
  });

  it("gives a message to its routines when the process checking it stopped", async () => {
    const { address: senderId } = await linkPerson("slack");
    const names = ["Plain desk", "Described desk"];
    for (const name of names)
      await system.routine.create({
        data: {
          spaceId: identity.spaceId,
          botId: identity.botId,
          userId: identity.userId,
          name,
          prompt: "Handle release requests.",
          crons: [],
          active: true,
          subscriptions: [
            {
              kind: "chat",
              provider: "slack",
              ...(name === "Described desk" ? { description: "asks about a release" } : {}),
            },
          ],
        },
      });
    try {
      const inbound = message({ conversationKey: `channel:check-${randomUUID()}`, senderId });
      const received = await runAsSystem("teamchat routing", () =>
        bridge().receive(inbound, { defer: true }),
      );
      const event = {
        type: "message",
        provider: "slack",
        handle: inbound.eventId,
        threadId: inbound.conversationId,
        isDirect: false,
        from: inbound.senderId,
        fromLabel: inbound.senderName,
        channelName: null,
        participants: [],
        content: inbound.content,
        mediaUrl: null,
      } satisfies MessagingInboundMessage;
      const started = async () =>
        (
          await system.message.findMany({
            where: {
              threadId: received.threadId,
              blocks: { array_contains: [{ kind: "delivery" }] },
            },
          })
        ).map(({ blocks }) => names.filter((name) => JSON.stringify(blocks).includes(name)));
      const answer = held<boolean>();
      const fits = vi.fn(() => answer.promise);
      const checking = runAsSystem("teamchat check", () =>
        wakeMessageRoutines(
          { prisma: system, events, jobs, eventJudge: { fits } },
          received,
          event,
          { deliveryProvider: "slack", externalMessageId: received.externalMessageId },
        ),
      );
      await vi.waitFor(() => expect(fits).toHaveBeenCalledOnce());
      expect(await job(teamChatEngageJobKey(received.externalMessageId))).toBeDefined();

      // As another process would, once the job is due.
      await teamChat(undefined, { fits: async () => true }).engageJob(received.externalMessageId);
      expect(await started()).toEqual([names]);

      answer.resolve(true);
      expect(await checking).toBe(true);
      expect(await started()).toEqual([names]);
      const settled = await row(received.externalMessageId);
      expect({ status: settled.status, run: settled.runId }).toEqual({
        status: "ignored",
        run: null,
      });
      expect(await job(teamChatEngageJobKey(received.externalMessageId))).toBeUndefined();
    } finally {
      await system.routine.deleteMany({ where: { botId: identity.botId, name: { in: names } } });
    }
  });

  it("gives a stopped process's message in a group on a person's own number to that app's routines, while its sender may start them", async () => {
    const { address: senderId, userId } = await linkPerson("linq");
    const names = ["Own plain", "Own described", "Slack only"];
    for (const name of names)
      await system.routine.create({
        data: {
          spaceId: identity.spaceId,
          botId: identity.botId,
          userId: identity.userId,
          name,
          prompt: "Handle release requests.",
          crons: [],
          active: true,
          subscriptions: [
            {
              kind: "chat",
              provider: name === "Slack only" ? "slack" : "linq",
              ...(name === "Own described" ? { description: "asks about a release" } : {}),
            },
          ],
        },
      });
    try {
      const recover = async () => {
        const received = await runAsSystem("teamchat routing", () =>
          bridge().receive(
            message({
              conversationKey: `channel:own-${randomUUID()}`,
              conversationId: `linq~personal-1:${randomUUID()}`,
              senderId,
            }),
            { defer: true },
          ),
        );
        await teamChat(undefined, { fits: async () => true }).engageJob(received.externalMessageId);
        const text = JSON.stringify(
          await system.message.findMany({ where: { threadId: received.threadId } }),
        );
        return names.filter((name) => text.includes(name));
      };
      expect(await recover()).toEqual(["Own plain", "Own described"]);
      await system.user.update({
        where: { id: userId },
        data: { deactivatedAt: new Date() },
      });
      expect(await recover()).toEqual([]);
    } finally {
      await system.routine.deleteMany({ where: { botId: identity.botId, name: { in: names } } });
    }
  });

  it("leaves a message another process is still mirroring to that process", async () => {
    const download = held();
    const storing = held();
    const first = bridge(teamChat(), async () => {
      storing.resolve();
      await download.promise;
      throw new Error("download failed");
    });
    const delivery = message({
      attachments: [
        { name: "plan.pdf", mimeType: "application/pdf", fetch: async () => new Uint8Array() },
      ],
    });

    const receiving = runAsSystem("teamchat first delivery", () => first.receive(delivery));
    await storing.promise;
    const redelivered = await runAsSystem("teamchat redelivery", () => bridge().receive(delivery));
    const leased = await heldLeases(system, [
      teamChatMirrorLeaseKey(redelivered.externalMessageId),
    ]);
    const waiting = await row(redelivered.externalMessageId);
    download.resolve();
    const received = await receiving;
    const answered = await row(received.externalMessageId);

    expect({
      redelivered: redelivered.deferred,
      leased: leased.size,
      waiting: { status: waiting.status, transcript: waiting.threadMessageId },
      answered: { status: answered.status, transcript: Boolean(answered.threadMessageId) },
      released: (await heldLeases(system, [teamChatMirrorLeaseKey(answered.id)])).size,
      transcripts: await system.message.count({
        where: { clientNonce: `teamchat-transcript:slack:${delivery.eventId}` },
      }),
    }).toEqual({
      redelivered: false,
      leased: 1,
      waiting: { status: "received", transcript: null },
      answered: { status: "running", transcript: true },
      released: 0,
      transcripts: 1,
    });
  });

  it("drops a message for a Space being deleted, keeping its transcript and starting no run", async () => {
    await system.space.update({
      where: { id: identity.spaceId },
      data: {
        deletingAt: new Date(),
        deletionClaimId: `organization-deletion:${identity.spaceId}:x`,
      },
    });
    try {
      const received = await runAsSystem("teamchat deleting", () => bridge().receive(message()));
      const dropped = await row(received.externalMessageId);
      expect({
        status: dropped.status,
        run: dropped.runId,
        transcript: Boolean(dropped.threadMessageId),
        backup: await job(teamChatEngageJobKey(dropped.id)),
      }).toEqual({ status: "ignored", run: null, transcript: true, backup: undefined });
    } finally {
      await system.space.update({
        where: { id: identity.spaceId },
        data: { deletingAt: null, deletionClaimId: null },
      });
    }
  });

  it("records a finished run's team-chat reply once and sends it to the thread it came from", async () => {
    const received = await runAsSystem("teamchat reply", () =>
      bridge().receive(message({ replyThreadId: "1700.1" })),
    );
    const { runId } = await row(received.externalMessageId);
    await system.run.update({ where: { id: runId! }, data: { status: "completed" } });
    const thread = await system.thread.findUniqueOrThrow({
      where: { id: received.threadId },
      select: { nextMessageSeq: true },
    });
    await system.message.create({
      data: {
        threadId: received.threadId,
        seq: thread.nextMessageSeq + 100,
        role: "bot",
        botId: identity.botId,
        runId,
        blocks: [{ kind: "text", text: "Release looks good." }],
      },
    });
    const { delivery, sent } = replies();
    // The finishing process and the run's reply job both deliver it.
    await Promise.all([delivery().deliverRun(runId!), delivery().deliverRun(runId!)]);
    expect(sent).toEqual([{ threadId: "slack:C-1:1700.1", body: "Release looks good." }]);
    expect((await row(received.externalMessageId)).status).toBe("delivered");
  });

  it("relays a delegated reply once, past the previous release's marker and its deferred drop", async () => {
    const received = await runAsSystem("teamchat delegation", () =>
      bridge().receive(message({ replyThreadId: "1800.1" })),
    );
    const { runId } = await row(received.externalMessageId);
    const asked = await reply(received.threadId, runId!, "Asking the research bot.");
    const delegated = async (text: string) => {
      const source = await system.message.create({
        data: {
          threadId: received.threadId,
          seq: await nextSeq(received.threadId),
          role: "user",
          blocks: [{ kind: "text", text: "Look into the release." }],
          replyToMessageId: asked.id,
        },
      });
      const task = await system.task.create({
        data: {
          spaceId: identity.spaceId,
          botId: identity.botId,
          userId: identity.userId,
          threadId: received.threadId,
          prompt: "delegated",
          status: "completed",
        },
      });
      const run = await system.run.create({
        data: {
          spaceId: identity.spaceId,
          botId: identity.botId,
          userId: identity.userId,
          threadId: received.threadId,
          taskId: task.id,
          status: "completed",
          trigger: "bot_message",
          sourceMessageId: source.id,
        },
      });
      await reply(received.threadId, run.id, text);
      return run.id;
    };
    const byPrevious = await delegated("Posted by the previous release.");
    const unposted = await delegated("Not posted yet.");
    const afterDrop = await delegated("Ended after the drop.");
    const marker = async (id: string) =>
      (
        await owner.query<{ marked: boolean }>(
          `SELECT "teamChatMirroredAt" IS NOT NULL AS marked FROM runs WHERE id = $1`,
          [id],
        )
      ).rows[0]?.marked;
    const migration = readFileSync(
      fileURLToPath(
        new URL(
          "../../../../packages/db/prisma/migrations/20261214120100_drop_hand_rolled_delivery_state/migration.sql",
          import.meta.url,
        ),
      ),
      "utf8",
    );
    const { delivery, sent } = replies();

    // While the previous release still runs: its marker stops this release, and this release's
    // own relay sets it so the previous release's bridge passes it over.
    await owner.query(`ALTER TABLE runs ADD COLUMN "teamChatMirroredAt" TIMESTAMP(3)`);
    await owner.query(
      `UPDATE runs SET "teamChatMirroredAt" = now() AT TIME ZONE 'UTC' WHERE id = $1`,
      [byPrevious],
    );
    await delivery().deliverRun(byPrevious);
    await Promise.all([delivery().deliverRun(unposted), delivery().deliverRun(unposted)]);
    expect(sent).toEqual([{ threadId: "slack:C-1:1800.1", body: "Not posted yet." }]);
    expect(await marker(unposted)).toBe(true);

    // The deferred drop, with the columns it drops put back.
    await owner.query(
      `ALTER TABLE messaging_outbound ADD COLUMN "attempts" INTEGER, ADD COLUMN "nextAttemptAt" TIMESTAMP(3)`,
    );
    await owner.query(
      `ALTER TABLE external_messages ADD COLUMN "attempts" INTEGER, ADD COLUMN "nextAttemptAt" TIMESTAMP(3),
         ADD COLUMN "lastError" TEXT, ADD COLUMN "providerReplyHandle" TEXT, ADD COLUMN "deliveredAt" TIMESTAMP(3)`,
    );
    await owner.query(migration);
    expect(
      await system.messagingOutbound.findUnique({
        where: { idempotencyKey: `team-chat-run:${byPrevious}` },
        select: { status: true, providerHandle: true, identityId: true, threadId: true },
      }),
    ).toEqual({ status: "sent", providerHandle: "", identityId: null, threadId: null });

    // A reply job still pending after the drop finds the carried row; a new relay goes out once.
    await delivery().deliverRun(byPrevious);
    await delivery().deliverRun(afterDrop);
    await delivery().deliverRun(afterDrop);
    expect(sent.map((post) => post.body)).toEqual(["Not posted yet.", "Ended after the drop."]);
  });

  it("decides a person's message on the next pass behind a full batch of digests not yet due", async () => {
    const conversationKey = `channel:digests-${randomUUID()}`;
    const judge = {
      decide: vi.fn(async (_input: { messages: Array<{ content: string }> }) => ({
        act: false,
        reason: "Nothing to add.",
      })),
    };
    await system.bot.update({
      where: { id: identity.botId },
      data: { teamChatAmbientEnabled: true },
    });
    const chat = teamChat(judge);
    const person = await runAsSystem("teamchat ambient", () =>
      bridge(chat).receive(message({ kind: "ambient", conversationKey, content: "Any update?" })),
    );
    const { externalConversationId } = await row(person.externalMessageId);
    await system.externalConversation.update({
      where: { id: externalConversationId },
      data: {
        automatedSenderPolicies: { "B-digest": { name: "Digest", mode: "rollup", rollupHours: 6 } },
      },
    });
    const judgedAt = new Date(Date.now() - 60 * 60 * 1000);
    const digest = (index: number, fields: object) => ({
      externalConversationId,
      providerEventId: `Ev-digest-${randomUUID()}`,
      kind: "ambient",
      senderId: "B-digest",
      senderName: "Digest",
      senderIsBot: true,
      content: `Build ${index} passed`,
      createdAt: new Date(Date.now() - 10 * 60 * 1000 + index),
      ...fields,
    });
    // Its last digest was decided an hour ago; 120 more wait for the period, all older than the person.
    await system.externalMessage.createMany({
      data: [
        digest(0, { status: "ignored", judgedAt }),
        ...Array.from({ length: 120 }, (_, index) => digest(index + 1, { status: "observed" })),
      ],
    });

    await chat.ambientJob(externalConversationId);

    expect(judge.decide).toHaveBeenCalledOnce();
    expect(judge.decide.mock.calls[0]![0].messages.map((m) => m.content)).toEqual(["Any update?"]);
    expect((await row(person.externalMessageId)).status).toBe("ignored");
    expect(
      await system.externalMessage.count({
        where: { externalConversationId, senderId: "B-digest", status: "observed" },
      }),
    ).toBe(120);
    const next = await owner.query<{ run_at: Date }>(
      `select run_at from graphile_worker._private_jobs where key = $1`,
      [`team_chat.ambient:${externalConversationId}`],
    );
    expect(next.rows[0]?.run_at.getTime()).toBe(judgedAt.getTime() + 6 * 60 * 60 * 1000);
  });

  it("decides a quiet conversation's ambient messages in one queued job", async () => {
    const conversationKey = `channel:ambient-${randomUUID()}`;
    const judge = { decide: vi.fn(async () => ({ act: true, reason: "Asked about a date." })) };
    await system.bot.update({
      where: { id: identity.botId },
      data: { teamChatAmbientEnabled: true },
    });
    const chat = teamChat(judge);
    const first = await runAsSystem("teamchat ambient", () =>
      bridge(chat).receive(message({ kind: "ambient", conversationKey, content: "Morning" })),
    );
    const second = await runAsSystem("teamchat ambient", () =>
      bridge(chat).receive(
        message({ kind: "ambient", conversationKey, content: "When does it ship?" }),
      ),
    );
    const { externalConversationId } = await row(first.externalMessageId);
    const decision = await job(`team_chat.ambient:${externalConversationId}`);
    expect(decision?.queue_name).toBe(`team_chat.ambient:${externalConversationId}`);

    await chat.ambientJob(externalConversationId);
    const [morning, question] = [
      await row(first.externalMessageId),
      await row(second.externalMessageId),
    ];
    expect(question.batchContext).toContain("Morning");
    const stored = await owner.query(
      'SELECT "batchContext", "engagementReason" FROM external_messages WHERE id = $1',
      [question.id],
    );
    expect(stored.rows[0]).toEqual({
      batchContext: expect.stringMatching(/^rkz1:/),
      engagementReason: expect.stringMatching(/^rkz1:/),
    });
    expect({
      judged: judge.decide.mock.calls.length,
      morning: morning.status,
      question: question.status,
      run: continued.includes(question.runId!),
    }).toEqual({ judged: 1, morning: "ignored", question: "running", run: true });
  });

  it("keeps a redelivered business message with the bot that took it before a relink", async () => {
    const [first, second] = await Promise.all(
      ["First", "Second"].map((name) =>
        createRepos(system).createBot(
          {
            userId: identity.userId,
            spaceId: identity.spaceId,
            email: address,
            isDeploymentOwner: false,
          },
          { name, description: "", instructions: "", notifyOnFinish: false },
        ),
      ),
    );
    const link = await system.messagingIdentity.create({
      data: {
        provider: "telegram",
        address,
        userId: identity.userId,
        spaceId: identity.spaceId,
        botId: first!.id,
      },
    });
    let deliver!: (event: MessagingInboundMessage) => Promise<void>;
    const chat = teamChat();
    const runtime = await startMessagingRuntime({
      app: new Hono(),
      prisma: system,
      events: events as never,
      jobs: graphile,
      sandbox: {} as never,
      secrets: {} as never,
      artifacts: {} as never,
      env: { maxUploadSizeBytes: 10, messagingOpenSignup: false } as never,
      messaging: {
        onInbound: (sink: typeof deliver) => {
          deliver = sink;
        },
        platforms: () => [],
      } as never,
      messagingInstallations: undefined,
      delivery: {} as never,
      teamChat: chat,
    });
    const business = (connection: string, handle: string) =>
      ({
        type: "message",
        provider: "telegram",
        handle,
        threadId: `telegram:biz:${connection}:222`,
        isDirect: true,
        from: "222",
        fromLabel: "Bob",
        businessOwnerAddress: address,
        workspaceId: `biz:${connection}`,
        conversationKey: "222",
        channelName: "Bob",
        participants: [],
        content: "Are you free tomorrow?",
        mediaUrl: null,
      }) satisfies MessagingInboundMessage;
    const taken = () =>
      system.externalMessage.findMany({
        where: { senderId: "222", externalConversation: { userId: identity.userId } },
        select: {
          id: true,
          providerEventId: true,
          status: true,
          externalConversation: { select: { botId: true, conversationId: true } },
        },
        orderBy: { createdAt: "asc" },
      });

    // The first delivery records the message, then fails, so Telegram sends it again.
    vi.spyOn(chat, "startAgentRun").mockRejectedValueOnce(new Error("connection lost"));
    await expect(deliver(business("conn-1", "222:21"))).rejects.toThrow("connection lost");
    const [recorded] = await taken();
    await system.messagingIdentity.update({
      where: { id: link.id },
      data: { botId: second!.id },
    });
    await chat.engageJob(recorded!.id);
    await deliver(business("conn-1", "222:21"));
    await deliver(business("conn-1", "222:22"));
    await deliver(business("conn-2", "222:21"));
    await runtime.stop();

    expect(
      (await taken()).map(({ providerEventId, status, externalConversation }) => [
        externalConversation.conversationId,
        providerEventId,
        externalConversation.botId,
        status,
      ]),
    ).toEqual([
      ["telegram:biz:conn-1:222", "222:21", first!.id, "running"],
      ["telegram:biz:conn-1:222", "222:22", second!.id, "running"],
      ["telegram:biz:conn-2:222", "222:21", second!.id, "running"],
    ]);
  });
});
