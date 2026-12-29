import { randomInt } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ChatSdkMessagingSurface,
  createEmulatedSendbluePlatform,
  MessagingDelivery,
  ScriptedAgentRuntime,
  SendBlueEmulator,
} from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import {
  createThreadEvents,
  createThreadMessage,
  formatMessagingLinkCode,
  issueMessagingLinkCode,
  runAsSystem,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { asSystem } from "../system-db.js";

process.env.WAKEUP_DRIVER = "memory";
process.env.SANDBOX_PROVIDER = "fake";
process.env.AGENT_RUNTIME = "scripted";

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
const describeMessaging = hasDb ? describe : describe.skip;

type App = {
  request: (input: string | Request, init?: RequestInit) => Response | Promise<Response>;
};

// Offline journeys: injected SendBlueEmulator fetch, no live vendor or paid line.
describeMessaging("messaging surface journeys", () => {
  let app: App;
  let stop: () => Promise<void>;
  let prisma: PrismaClient;
  let continueRun: (runId: string) => Promise<unknown>;
  const emulator = new SendBlueEmulator();
  const platform = createEmulatedSendbluePlatform(emulator);
  const messaging = new ChatSdkMessagingSurface([platform]);
  let delivery: MessagingDelivery;
  let dataDir = "";
  // Unique per run: identities, threads, and outbox rows persist in the dev
  // database. Random E.164 fixtures — a timestamp suffix repeats within
  // hours and collides with earlier runs.
  const stamp = Date.now();
  const uniqueNumber = () => `+1555${String(randomInt(10_000_000)).padStart(7, "0")}`;
  const sender = uniqueNumber();
  const dmHandle = `journey-dm-${stamp}`;
  // Channels key on the opaque Chat SDK thread id, not the raw vendor group
  // id; derive expectations exactly as the production adapter encodes them.
  const groupThreadId = (groupId: string) =>
    platform.adapter.encodeThreadId({ fromNumber: emulator.phoneNumber, groupId });
  const dmThreadId = (address: string) => platform.directThreadId!(address);
  const findIdentity = (address: string) =>
    prisma.messagingIdentity.findUnique({
      where: { provider_address: { provider: "sendblue", address } },
    });
  const requireIdentity = (address: string) =>
    prisma.messagingIdentity.findUniqueOrThrow({
      where: { provider_address: { provider: "sendblue", address } },
    });

  /** Text answers apply only to a request the person has received. */
  const waitForInviteSent = async (address: string) => {
    const identity = await waitForDatabase(async () => findIdentity(address));
    await waitForDatabase(async () =>
      prisma.messagingOutbound.findFirst({
        where: {
          identityId: identity.id,
          idempotencyKey: { startsWith: "invite:" },
          status: "sent",
        },
      }),
    );
  };

  /** A DM to the bot, returned once its reply has gone out, as a person would see it. */
  const dmAndWaitForReply = async (address: string, content: string, handle: string) => {
    const res = await app.request(
      emulator.buildInboundRequest({ fromNumber: address, content, handle }),
    );
    expect(res.status).toBe(200);
    const identity = await waitForDatabase(async () => findIdentity(address));
    const thread = await waitForDatabase(async () =>
      prisma.thread.findFirst({ where: { botId: identity.botId } }),
    );
    const message = await waitForDatabase(async () =>
      prisma.message.findUnique({
        where: {
          threadId_clientNonce: {
            threadId: thread.id,
            clientNonce: `messaging-verified:sendblue:${handle}`,
          },
        },
      }),
    );
    await waitForDatabase(async () => {
      const run = await prisma.run.findFirst({ where: { sourceMessageId: message.id } });
      return run?.messagingMirroredAt ? run : null;
    });
    return identity;
  };

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-messaging-"));
    const { createApp } = await import("@rakazo/api/app");
    const handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      // These journeys exercise the Poke-style open line; the linking journey
      // below covers the default (linking-only) posture explicitly.
      messagingOpenSignup: true,
      messaging,
    });
    app = handles.app;
    stop = handles.stop;
    prisma = asSystem(handles.prisma);
    continueRun = (runId) =>
      runAsSystem("background job run.continue", () =>
        handles.executor.continueRun(runId, "messaging-journey"),
      );
    delivery = new MessagingDelivery({
      prisma,
      messaging,
      events: createThreadEvents(prisma),
      jobs: handles.jobs,
      artifacts: { get: vi.fn(async () => new Uint8Array()) },
    });
  });

  afterAll(async () => {
    try {
      await stop?.();
    } finally {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("provisions on first text, runs the bot, and mirrors the reply back out", async () => {
    const res = await app.request(
      emulator.buildInboundRequest({
        fromNumber: sender,
        content: "hello there",
        handle: dmHandle,
      }),
    );
    expect(res.status).toBe(200);

    // The Chat SDK adapter dispatches inbound processing without awaiting it,
    // so all effects behind the 200 are eventually consistent.
    const identity = await waitForDatabase(async () => findIdentity(sender));
    // A non-null provider handle is the last durable signal of the whole
    // mirror loop (the claim flips status before the provider call lands).
    await waitForDatabase(async () =>
      Boolean(
        await prisma.messagingOutbound.findFirst({
          where: {
            identityId: identity.id,
            kind: "dm",
            status: "sent",
            providerHandle: { not: null },
          },
        }),
      ),
    );
    expect(emulator.sent.some((send) => send.kind === "dm" && send.to === sender)).toBe(true);

    // The counter increments one statement after providerHandle lands, so
    // poll rather than racing the drain's last write.
    const refreshed = await waitForDatabase(async () => {
      const row = await findIdentity(sender);
      return row?.outboundSinceInbound === 1 ? row : null;
    });
    // The 1:1 conversation id is learned from the inbound webhook; outbound
    // DMs resolve through it instead of a provider lookup.
    expect(refreshed.dmThreadId).toBe(dmThreadId(sender));
    const outbound = await prisma.messagingOutbound.findMany({
      where: { identityId: identity.id, kind: "dm" },
    });
    expect(outbound).toHaveLength(1);
    expect(outbound[0]?.providerHandle).toBeTruthy();

    const userMessage = await prisma.message.findFirst({
      where: {
        threadId: (await prisma.thread.findFirstOrThrow({ where: { botId: identity.botId } })).id,
        role: "user",
      },
    });
    expect(userMessage?.clientNonce).toBe(`messaging-verified:sendblue:${dmHandle}`);
  });

  it("returns an independent subagent's result to the DM that requested it", async () => {
    const address = uniqueNumber();
    const handle = `helper-dm-${stamp}`;
    await dmAndWaitForReply(address, "summarize the venue notes in the background", handle);
    const identity = await requireIdentity(address);
    const result = await waitForDatabase(async () =>
      prisma.run.findFirst({
        where: {
          botId: identity.botId,
          trigger: "helper_result",
          status: "completed",
          messagingMirroredAt: { not: null },
        },
      }),
    );
    const reply = await prisma.message.findFirstOrThrow({
      where: { runId: result.id, role: "bot" },
    });
    await waitForDatabase(async () =>
      prisma.messagingOutbound.findFirst({
        where: { sourceMessageId: reply.id, identityId: identity.id, kind: "dm", status: "sent" },
      }),
    );
    expect(emulator.sent.some((send) => send.kind === "dm" && send.to === address)).toBe(true);
  });

  it("replays the same handle without a duplicate message or send", async () => {
    const replay = await app.request(
      emulator.buildInboundRequest({
        fromNumber: sender,
        content: "hello there",
        handle: dmHandle,
      }),
    );
    expect(replay.status).toBe(200);

    // Give any erroneous duplicate work a chance to appear.
    await new Promise((resolve) => setTimeout(resolve, 500));

    const identity = await requireIdentity(sender);
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: identity.botId } });
    const userMessages = await prisma.message.findMany({
      where: { threadId: thread.id, role: "user" },
    });
    expect(userMessages).toHaveLength(1);
    const outbound = await prisma.messagingOutbound.findMany({
      where: { identityId: identity.id, kind: "dm" },
    });
    expect(outbound).toHaveLength(1);
    expect(emulator.sent.filter((send) => send.kind === "dm" && send.to === sender)).toHaveLength(
      1,
    );
  });

  it("answers a text sent while an app turn is working back in the chat it came from", async () => {
    const texter = uniqueNumber();
    await app.request(
      emulator.buildInboundRequest({
        fromNumber: texter,
        content: "hello",
        handle: `journey-busy-hello-${stamp}`,
      }),
    );
    const identity = await waitForDatabase(async () => findIdentity(texter));
    const sentReplies = () =>
      prisma.messagingOutbound.count({
        where: { identityId: identity.id, kind: "dm", providerHandle: { not: null } },
      });
    await waitForDatabase(async () => (await sentReplies()) === 1);

    // The owner started a turn in the app; it is still queued when the text arrives.
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: identity.botId } });
    const appRun = await prisma.run.create({
      data: {
        spaceId: identity.spaceId,
        botId: identity.botId,
        threadId: thread.id,
        prompt: "Plan the offsite",
        userId: identity.userId,
        status: "queued",
        trigger: "user",
      },
    });

    const histories = new Map<string, string>();
    const scripted = ScriptedAgentRuntime.prototype.run;
    const runtime = vi.spyOn(ScriptedAgentRuntime.prototype, "run").mockImplementation(function (
      this: ScriptedAgentRuntime,
      request,
      context,
    ) {
      histories.set(request.runId, JSON.stringify(request.history));
      return scripted.call(this, request, context);
    });
    try {
      await app.request(
        emulator.buildInboundRequest({
          fromNumber: texter,
          content: "How is it going?",
          handle: `journey-busy-status-${stamp}`,
        }),
      );
      await waitForDatabase(async () => {
        const run = await prisma.run.findUniqueOrThrow({ where: { id: appRun.id } });
        return run.status === "completed";
      });
      // The app turn's reply stays in the app, so the text needs its own reply by text.
      await waitForDatabase(async () => (await sentReplies()) === 2);
    } finally {
      runtime.mockRestore();
    }
    expect(emulator.sent.filter((send) => send.kind === "dm" && send.to === texter)).toHaveLength(
      2,
    );
    // Only the run that answers the text sees it.
    const continuation = await prisma.run.findFirstOrThrow({
      where: { threadId: thread.id, trigger: "messaging", createdAt: { gt: appRun.createdAt } },
    });
    expect(histories.get(appRun.id)).not.toContain("How is it going?");
    expect(histories.get(continuation.id)).toContain("How is it going?");
  });

  it("asks the owner before a text over SMS or RCS creates a bot", async () => {
    const texter = uniqueNumber();
    const identity = await dmAndWaitForReply(texter, "hello", `journey-bot-hello-${stamp}`);
    const { botId, spaceId, userId } = identity;
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId } });
    const botNames = async () =>
      (await prisma.bot.findMany({ where: { userId }, orderBy: { name: "asc" } }))
        .map((bot) => bot.name)
        .filter((name) => name.startsWith("Text"));
    const settled = (where: { id: string } | { sourceMessageId: string }) =>
      waitForDatabase(async () => {
        const run = await prisma.run.findFirst({ where });
        return run && ["waiting_input", "completed", "failed"].includes(run.status) ? run : null;
      });

    // iMessage proves the sender, so the owner's request needs no card.
    await dmAndWaitForReply(texter, "spawn a bot named TextOne", `journey-bot-imessage-${stamp}`);
    expect(await botNames()).toEqual(["TextOne"]);

    // An iMessage run already at work that took in an SMS, as claimSteering records it.
    const source = await createThreadMessage(prisma, {
      threadId: thread.id,
      role: "user",
      authorUserId: userId,
      clientNonce: `messaging:sendblue:journey-bot-source-${stamp}`,
      blocks: [{ kind: "text", text: "spawn a bot named TextTwo" }],
    });
    const run = await prisma.run.create({
      data: {
        spaceId,
        botId,
        threadId: thread.id,
        userId,
        sourceMessageId: source.id,
        prompt: "spawn a bot named TextTwo",
        status: "queued",
        trigger: "messaging",
      },
    });
    const joined = await createThreadMessage(prisma, {
      threadId: thread.id,
      role: "user",
      authorUserId: userId,
      clientNonce: `messaging-unverified:sendblue:journey-bot-joined-${stamp}`,
      blocks: [{ kind: "text", text: "Mid-run text" }],
    });
    await prisma.steeringMessage.create({
      data: {
        messageId: joined.id,
        botId,
        userId,
        runId: run.id,
        claimedAt: new Date(),
        originTrigger: "messaging",
      },
    });
    await continueRun(run.id);
    expect((await settled({ id: run.id })).status).toBe("waiting_input");
    await prisma.run.update({ where: { id: run.id }, data: { status: "cancelled" } });

    const handle = `journey-bot-sms-${stamp}`;
    await app.request(
      emulator.buildInboundRequest({
        fromNumber: texter,
        content: "spawn a bot named TextThree",
        handle,
        service: "SMS",
      }),
    );
    const text = await waitForDatabase(async () =>
      prisma.message.findFirst({
        where: { threadId: thread.id, clientNonce: `messaging-unverified:sendblue:${handle}` },
      }),
    );
    expect((await settled({ sourceMessageId: text.id })).status).toBe("waiting_input");
    expect(await botNames()).toEqual(["TextOne"]);
  });

  it("runs the channel loop: discovery, invite, intro, YES, fan-out, attributed post", async () => {
    const stranger = uniqueNumber();
    const groupId = `grp-${stamp}`;
    const threadId = groupThreadId(groupId);

    // 1. Discovery: first group message creates the channel, invites the
    // linked sender, and posts one intro for the unlinked stranger.
    const discovery = await app.request(
      emulator.buildInboundRequest({
        fromNumber: sender,
        content: "hey everyone",
        groupId,
        participants: [sender, stranger, emulator.phoneNumber],
        handle: `grp-discover-${stamp}`,
      }),
    );
    expect(discovery.status).toBe(200);

    await waitForDatabase(async () =>
      Boolean(
        await prisma.messagingOutbound.findFirst({
          where: { threadId, kind: "intro", status: "sent", providerHandle: { not: null } },
        }),
      ),
    );
    const channel = await prisma.messagingChannel.findUniqueOrThrow({ where: { threadId } });
    expect(channel.provider).toBe("sendblue");
    const members = await prisma.messagingChannelMember.findMany({
      where: { channelId: channel.id },
      orderBy: { address: "asc" },
    });
    expect(members).toHaveLength(2);
    const senderMember = members.find((m) => m.address === sender);
    expect(senderMember?.status).toBe("invited");
    expect(senderMember?.identityId).toBeTruthy();
    const strangerMember = members.find((m) => m.address === stranger);
    expect(strangerMember?.identityId).toBeNull();
    // invite DM went out to the sender, intro went to the group, both once
    expect(
      emulator.sent.filter((send) => send.kind === "group" && send.groupId === groupId),
    ).toHaveLength(1);
    // the invited-only sender's message was not fanned out to any bot
    const identity = await requireIdentity(sender);
    const runsBefore = await prisma.run.count({ where: { botId: identity.botId } });

    // 2. The owner approves by text command over iMessage; SMS cannot prove the sender.
    await waitForInviteSent(sender);
    const yes = await app.request(
      emulator.buildInboundRequest({
        fromNumber: sender,
        content: "YES",
        handle: `grp-yes-${stamp}`,
      }),
    );
    expect(yes.status).toBe(200);
    await waitForDatabase(async () => {
      const member = await prisma.messagingChannelMember.findUnique({
        where: { channelId_address: { channelId: channel.id, address: sender } },
      });
      return member?.status === "approved";
    });

    // 3. The next group message fans out to the approved bot, whose reply
    // is posted back to the group with attribution.
    const second = await app.request(
      emulator.buildInboundRequest({
        fromNumber: sender,
        content: "what do you think?",
        groupId,
        participants: [sender, stranger, emulator.phoneNumber],
        handle: `grp-second-${stamp}`,
      }),
    );
    expect(second.status).toBe(200);

    await waitForDatabase(async () =>
      Boolean(
        await prisma.messagingOutbound.findFirst({
          where: { threadId, kind: "group", status: "sent", providerHandle: { not: null } },
        }),
      ),
    );
    const posts = await prisma.messagingOutbound.findMany({
      where: { threadId, kind: "group", status: "sent" },
    });
    expect(posts).toHaveLength(1);
    // Messaging-provisioned users default to "<Provider> <last4>".
    expect(posts[0]?.body).toMatch(/^Sendblue's agent: /);
    expect(await prisma.run.count({ where: { botId: identity.botId } })).toBeGreaterThan(
      runsBefore,
    );
    await app.request(
      emulator.buildInboundRequest({
        fromNumber: sender,
        content: "summarize the venue notes in the background",
        groupId,
        participants: [sender, stranger, emulator.phoneNumber],
        handle: `grp-helper-${stamp}`,
      }),
    );
    const result = await waitForDatabase(async () =>
      prisma.run.findFirst({
        where: {
          botId: identity.botId,
          trigger: "helper_result",
          status: "completed",
          messagingMirroredAt: { not: null },
        },
      }),
    );
    const reply = await prisma.message.findFirstOrThrow({
      where: { runId: result.id, role: "bot" },
    });
    await waitForDatabase(async () =>
      prisma.messagingOutbound.findFirst({
        where: { sourceMessageId: reply.id, threadId, kind: "group", status: "sent" },
      }),
    );
    expect(
      await prisma.messagingOutbound.count({ where: { sourceMessageId: reply.id, kind: "dm" } }),
    ).toBe(0);
    // A private answer in the helper must also protect later parent replies. The source
    // blocks are sealed in Postgres, so this exercises decoding rather than a JSON filter.
    if (!result.delegatedFromRunId) throw new Error("Helper result has no originating helper");
    const helper = await prisma.run.findUniqueOrThrow({ where: { id: result.delegatedFromRunId } });
    await createThreadMessage(prisma, {
      threadId: helper.threadId,
      botId: helper.botId,
      runId: helper.id,
      role: "bot",
      blocks: [
        {
          kind: "ask",
          text: "Private question",
          status: "answered",
          answer: "Private fixture answer",
        },
      ],
    });
    const privateReply = await createThreadMessage(prisma, {
      threadId: result.threadId,
      botId: result.botId,
      runId: result.id,
      role: "bot",
      blocks: [{ kind: "text", text: "A response influenced by a private answer" }],
    });
    await delivery.deliverRun(result.id);
    expect(
      await prisma.messagingOutbound.count({ where: { sourceMessageId: privateReply.id } }),
    ).toBe(0);
  });

  it("rejects a bad signing secret", async () => {
    const intruder = uniqueNumber();
    const request = emulator.buildInboundRequest({
      fromNumber: intruder,
      content: "intruder",
    });
    const res = await app.request(request.url, {
      method: "POST",
      headers: { "content-type": "application/json", "sb-signing-secret": "wrong" },
      body: await request.text(),
    });
    expect(res.status).toBe(401);
    expect(await findIdentity(intruder)).toBeNull();
  });

  it("declines a channel invite on NO without waking the bot", async () => {
    const owner = uniqueNumber();
    const stranger = uniqueNumber();
    const groupId = `grp-no-${stamp}`;

    const identity = await dmAndWaitForReply(owner, "link me", `no-dm-${stamp}`);
    const runsBefore = await prisma.run.count({ where: { botId: identity.botId } });

    const discovery = await app.request(
      emulator.buildInboundRequest({
        fromNumber: owner,
        content: "group hello",
        groupId,
        participants: [owner, stranger, emulator.phoneNumber],
        handle: `no-discover-${stamp}`,
      }),
    );
    expect(discovery.status).toBe(200);
    const channel = await waitForDatabase(async () =>
      prisma.messagingChannel.findUnique({ where: { threadId: groupThreadId(groupId) } }),
    );

    await waitForInviteSent(owner);
    const no = await app.request(
      emulator.buildInboundRequest({
        fromNumber: owner,
        content: "NO",
        handle: `no-cmd-${stamp}`,
      }),
    );
    expect(no.status).toBe(200);
    await waitForDatabase(async () => {
      const member = await prisma.messagingChannelMember.findUnique({
        where: { channelId_address: { channelId: channel.id, address: owner } },
      });
      return member?.status === "declined";
    });

    const ignored = await app.request(
      emulator.buildInboundRequest({
        fromNumber: owner,
        content: "should not fan out",
        groupId,
        participants: [owner, stranger, emulator.phoneNumber],
        handle: `no-ignored-${stamp}`,
      }),
    );
    expect(ignored.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await prisma.run.count({ where: { botId: identity.botId } })).toBe(runsBefore);
  });

  it("stops the owner's work on a direct STOP and answers an idle one; media and group stops stay messages", async () => {
    const owner = uniqueNumber();
    const groupId = `grp-stop-${stamp}`;
    const note = "Stopped. Anything already done stays done.";
    const text = (content: string, handle: string, extra: Record<string, unknown> = {}) =>
      app.request(emulator.buildInboundRequest({ fromNumber: owner, content, handle, ...extra }));
    const runStatus = async (id: string) =>
      (await prisma.run.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
    const running = () =>
      waitForDatabase(async () =>
        prisma.run.findFirst({ where: { botId: identity.botId, status: "running" } }),
      );
    const confirmations = async () =>
      (
        await prisma.messagingOutbound.findMany({
          where: { identityId: identity.id },
          select: { body: true },
        })
      ).filter((row) => row.body === note).length;
    const notes = async () =>
      (await prisma.message.findMany({ where: { threadId: thread.id, role: "system" } })).filter(
        (message: { blocks: unknown }) => JSON.stringify(message.blocks).includes(note),
      ).length;

    await text("keep working until I stop you", `stop-work-${stamp}`);
    const identity = await waitForDatabase(async () => findIdentity(owner));
    const thread = await prisma.thread.findFirstOrThrow({ where: { botId: identity.botId } });
    const first = await running();

    await text("stop", `stop-group-${stamp}`, {
      groupId,
      participants: [owner, uniqueNumber(), emulator.phoneNumber],
    });
    await text("stop", `stop-media-${stamp}`, { mediaUrl: "https://cdn.example.test/photo.jpg" });
    await waitForDatabase(async () =>
      Boolean(
        await prisma.message.findFirst({
          where: {
            threadId: thread.id,
            clientNonce: `messaging-verified:sendblue:stop-media-${stamp}`,
          },
        }),
      ),
    );
    expect(await runStatus(first.id)).toBe("running");

    expect((await text("STOP.", `stop-dm-${stamp}`)).status).toBe(200);
    await waitForDatabase(async () => (await runStatus(first.id)) === "cancelled");
    await waitForDatabase(async () =>
      emulator.sent.some((send) => send.kind === "dm" && send.to === owner && send.body === note),
    );

    const runs = await prisma.run.count({ where: { botId: identity.botId } });
    expect([await confirmations(), await notes()]).toEqual([1, 1]);

    // Nothing running: still the command, answered without a turn.
    await text("stop", `stop-idle-${stamp}`);
    await waitForDatabase(async () =>
      emulator.sent.some(
        (send) => send.kind === "dm" && send.to === owner && send.body === "Nothing is running.",
      ),
    );
    expect(await prisma.run.count({ where: { botId: identity.botId } })).toBe(runs);
    expect([await confirmations(), await notes()]).toEqual([1, 1]);
  });

  it("leaves an approved channel on LEAVE and can rejoin via a later invite", async () => {
    const owner = uniqueNumber();
    const stranger = uniqueNumber();
    const groupId = `grp-leave-${stamp}`;

    await dmAndWaitForReply(owner, "link me again", `leave-dm-${stamp}`);

    const discovery = await app.request(
      emulator.buildInboundRequest({
        fromNumber: owner,
        content: "group hello",
        groupId,
        participants: [owner, stranger, emulator.phoneNumber],
        handle: `leave-discover-${stamp}`,
      }),
    );
    expect(discovery.status).toBe(200);
    const channel = await waitForDatabase(async () =>
      prisma.messagingChannel.findUnique({ where: { threadId: groupThreadId(groupId) } }),
    );

    await waitForInviteSent(owner);
    const yes = await app.request(
      emulator.buildInboundRequest({
        fromNumber: owner,
        content: "YES",
        handle: `leave-yes-${stamp}`,
      }),
    );
    expect(yes.status).toBe(200);
    await waitForDatabase(async () => {
      const member = await prisma.messagingChannelMember.findUnique({
        where: { channelId_address: { channelId: channel.id, address: owner } },
      });
      return member?.status === "approved";
    });

    const leave = await app.request(
      emulator.buildInboundRequest({
        fromNumber: owner,
        content: "LEAVE",
        handle: `leave-cmd-${stamp}`,
      }),
    );
    expect(leave.status).toBe(200);
    await waitForDatabase(async () => {
      const member = await prisma.messagingChannelMember.findUnique({
        where: { channelId_address: { channelId: channel.id, address: owner } },
      });
      return member?.status === "left";
    });

    const rejoin = await app.request(
      emulator.buildInboundRequest({
        fromNumber: owner,
        content: "back again",
        groupId,
        participants: [owner, stranger, emulator.phoneNumber],
        handle: `leave-rejoin-${stamp}`,
      }),
    );
    expect(rejoin.status).toBe(200);
    await waitForDatabase(async () => {
      const member = await prisma.messagingChannelMember.findUnique({
        where: { channelId_address: { channelId: channel.id, address: owner } },
      });
      return member?.status === "invited";
    });
  });

  it("answers a group invite by text only right after it", async () => {
    const owner = uniqueNumber();
    const stranger = uniqueNumber();
    const groupId = `grp-answer-${stamp}`;
    await dmAndWaitForReply(owner, "hello", `answer-dm-${stamp}`);
    const discovery = await app.request(
      emulator.buildInboundRequest({
        fromNumber: owner,
        content: "group hello",
        groupId,
        participants: [owner, stranger, emulator.phoneNumber],
        handle: `answer-discover-${stamp}`,
      }),
    );
    expect(discovery.status).toBe(200);
    const channel = await waitForDatabase(async () =>
      prisma.messagingChannel.findUnique({ where: { threadId: groupThreadId(groupId) } }),
    );
    const memberStatus = async () =>
      (
        await prisma.messagingChannelMember.findUnique({
          where: { channelId_address: { channelId: channel.id, address: owner } },
        })
      )?.status;
    await waitForDatabase(async () => (await memberStatus()) === "invited");
    await waitForInviteSent(owner);

    // Once the bot has said something since, a bare YES is a reply to the bot.
    await dmAndWaitForReply(owner, "Should I book the table?", `answer-question-${stamp}`);
    await dmAndWaitForReply(owner, "YES", `answer-yes-${stamp}`);
    expect(await memberStatus()).toBe("invited");
  });

  it("marks a mirrored reply failed when the outbound status webhook reports ERROR", async () => {
    const texter = uniqueNumber();
    const handle = `fail-status-dm-${stamp}`;
    const res = await app.request(
      emulator.buildInboundRequest({
        fromNumber: texter,
        content: "please reply",
        handle,
      }),
    );
    expect(res.status).toBe(200);

    const identity = await waitForDatabase(async () => findIdentity(texter));
    const outbound = await waitForDatabase(async () =>
      prisma.messagingOutbound.findFirst({
        where: {
          identityId: identity.id,
          kind: "dm",
          status: "sent",
          providerHandle: { not: null },
        },
      }),
    );
    expect(outbound.providerHandle).toBeTruthy();

    const status = await app.request(
      emulator.buildStatusRequest({ handle: outbound.providerHandle!, status: "ERROR" }),
    );
    expect(status.status).toBe(200);
    await waitForDatabase(async () => {
      const row = await prisma.messagingOutbound.findUnique({ where: { id: outbound.id } });
      return row?.status === "failed";
    });
  });

  it("still accepts sendblue inbound on the legacy phone webhook path", async () => {
    const texter = uniqueNumber();
    const source = emulator.buildInboundRequest({
      fromNumber: texter,
      content: "legacy path",
      handle: `legacy-dm-${stamp}`,
    });
    const res = await app.request("https://rakazo.test/api/v1/phone/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sb-signing-secret": emulator.signingSecret,
      },
      body: await source.text(),
    });
    expect(res.status).toBe(200);
    // Provisioning proves the legacy route reached the sendblue platform.
    await waitForDatabase(async () => findIdentity(texter));
  });

  it("ignores a nested vendor envelope that is not a flat inbound message", async () => {
    const stranger = uniqueNumber();
    // A mistaken parser that unwraps `data` would treat this as a message and
    // provision. The SendBlue inbound shape is flat; nested envelopes are ignored.
    const res = await app.request("https://rakazo.test/api/v1/phone/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sb-signing-secret": emulator.signingSecret,
      },
      body: JSON.stringify({
        data: {
          content: "should not provision",
          is_outbound: false,
          status: "RECEIVED",
          service: "iMessage",
          message_handle: `envelope-trap-${stamp}`,
          from_number: stranger,
          to_number: emulator.phoneNumber,
          sendblue_number: emulator.phoneNumber,
          participants: [stranger, emulator.phoneNumber],
        },
      }),
    });
    expect(res.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await findIdentity(stranger)).toBeNull();
  });

  // Runs last: it unlinks the first journey's identity to free its bot.
  it("links a new address to an existing account via a web-issued code", async () => {
    const owner = await requireIdentity(sender);
    // Unlink (as the web UI would) so the bot is free to link again.
    await prisma.messagingIdentity.delete({ where: { id: owner.id } });
    const issued = await issueMessagingLinkCode(prisma, {
      userId: owner.userId,
      spaceId: owner.spaceId,
      botId: owner.botId,
    });
    const newAddress = uniqueNumber();
    const response = await app.request(
      emulator.buildInboundRequest({
        fromNumber: newAddress,
        content: formatMessagingLinkCode(issued.code),
      }),
    );
    expect(response.status).toBe(200);
    // Whoever holds the chat confirms: the code alone asks, and binds nothing.
    await waitForDatabase(async () =>
      emulator.sent.find(
        (message) => message.to === newAddress && message.body.endsWith("Reply YES to connect."),
      ),
    );
    expect(await findIdentity(newAddress)).toBeNull();
    const yes = await app.request(
      // Sent after the prompt, which the emulator's own clock would not say.
      emulator.buildInboundRequest({
        fromNumber: newAddress,
        content: "YES",
        dateSent: new Date().toISOString(),
      }),
    );
    expect(yes.status).toBe(200);
    const linked = await waitForDatabase<{ userId: string; botId: string }>(() =>
      findIdentity(newAddress),
    );
    expect(linked.userId).toBe(owner.userId);
    expect(linked.botId).toBe(owner.botId);
    // The confirmation DM drains through the vendor to the new address.
    await waitForDatabase(async () =>
      emulator.sent.find(
        (message) => message.to === newAddress && message.body.startsWith("Linked"),
      ),
    );
    // The code is single-use: a replay never binds another address to the
    // issuer's account. (This suite runs the open line, so the replayer
    // auto-provisions a fresh account of their own instead.)
    const replayAddress = uniqueNumber();
    const replay = await app.request(
      emulator.buildInboundRequest({
        fromNumber: replayAddress,
        content: formatMessagingLinkCode(issued.code),
      }),
    );
    expect(replay.status).toBe(200);
    const replayIdentity = await waitForDatabase<{ userId: string; botId: string }>(() =>
      findIdentity(replayAddress),
    );
    expect(replayIdentity.userId).not.toBe(owner.userId);
    expect(replayIdentity.botId).not.toBe(owner.botId);
  });
});

async function waitForDatabase<T>(pred: () => Promise<T | false | null | undefined>): Promise<T> {
  return vi.waitFor(
    async () => {
      const value = await pred();
      if (value) return value as T;
      throw new Error("timeout waiting for database state");
    },
    { timeout: 15_000, interval: 25 },
  );
}
