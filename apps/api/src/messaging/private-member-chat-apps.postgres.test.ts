import { randomBytes } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import type { MessagingInboundMessage } from "@rakazo/adapter-kit";
import { MessagingDelivery } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessageInTransaction,
  redeemMessagingLinkCode,
  removeSpaceMember,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { createMessagingInboundHandler } from "./messaging-inbound.js";

// The runtime login applies row-level security as a deployment does; the owner login seeds.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

describe.skipIf(!enabled)("chat apps on a private bot (API, PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const organizationId = `chatapp-org-${suffix}`;
  const spaceId = `chatapp-space-${suffix}`;
  const alice = `chatapp-alice-${suffix}`;
  const bob = `chatapp-bob-${suffix}`;
  const carol = `chatapp-carol-${suffix}`;
  const botId = `chatapp-bot-${suffix}`;
  const installationId = `chatapp-install-${suffix}`;
  const workspaceId = `T${suffix}`;
  const address = (userId: string) => `${userId}-phone`;
  const workspaceAddress = (userId: string) => `${workspaceId}:${userId}`;
  const group = `telegram:group-${suffix}`;
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let db: PrismaClient;
  let sharedThreadId: string;
  let inbound: (event: MessagingInboundMessage) => Promise<void>;
  let delivery: MessagingDelivery;
  const jobs = {
    cancel: vi.fn(async () => undefined),
    enqueue: vi.fn(async () => undefined),
    enqueueIn: vi.fn(async () => undefined),
    enqueueManyIn: vi.fn(async () => undefined),
    cancelIn: vi.fn(async () => undefined),
    pendingUntil: vi.fn(async () => ({ until: null, own: false })),
    lockQueueIn: vi.fn(async () => undefined),
    releaseFollowersIn: vi.fn(async () => undefined),
    close: vi.fn(),
  };

  const actor = (userId: string): Actor => ({
    spaceId,
    userId,
    email: `${userId}@rakazo.test`,
    isDeploymentOwner: false,
  });
  const as = (userId: string) =>
    createRouterClient(
      createRouter({
        prisma: db,
        env: {},
        events: createThreadEvents(db),
        memory: new MarkdownMemoryStore(db),
        jobs,
        artifacts: { put: vi.fn(), remove: vi.fn() },
        memoryProviders: { resolve: vi.fn(async () => null) },
      } as unknown as RouterDeps),
      { context: { actor: actor(userId) } },
    );
  const privateChatOf = (userId: string) =>
    system.thread.findUniqueOrThrow({
      where: { memberBotId_memberUserId: { memberBotId: botId, memberUserId: userId } },
      select: { id: true },
    });
  const identityOf = (provider: string, from: string) =>
    system.messagingIdentity.findUnique({
      where: { provider_address: { provider, address: from } },
    });
  const directMessage = (
    from: string,
    content: string,
    workspace = false,
  ): MessagingInboundMessage => ({
    type: "message",
    provider: workspace ? "slack" : "telegram",
    handle: `in-${randomBytes(6).toString("hex")}`,
    threadId: workspace ? `slack~${installationId}:${from}` : `telegram:${from}`,
    isDirect: true,
    from,
    fromLabel: null,
    channelName: null,
    participants: [],
    content,
    mediaUrl: null,
    ...(workspace && {
      workspaceId,
      installationId,
      installationSpaceId: spaceId,
      installationBotId: botId,
    }),
  });
  /**
   * Links a person's chat app the way the app does: a code from settings, sent from the app,
   * confirmed there with YES when the address is new.
   */
  const link = async (userId: string, from: string, workspace = false) => {
    const issued = await as(userId).messaging.link.start({ botId });
    const fresh = !(await identityOf(workspace ? "slack" : "telegram", from));
    await inbound(directMessage(from, issued.code, workspace));
    if (fresh) {
      // Nothing is sent here: the prompt goes out as a provider would take it.
      await system.messagingOutbound.updateMany({
        where: { idempotencyKey: { startsWith: "link-ask:" }, threadId: { endsWith: `:${from}` } },
        data: {
          status: "sent",
          providerHandle: `out-${from}`,
          createdAt: new Date(Date.now() - 1_000),
        },
      });
      await inbound(directMessage(from, "YES", workspace));
    }
    return issued;
  };
  /** The chats a message from this address reached. */
  const chatsReachedBy = async (text: string) =>
    (
      await system.message.findMany({
        where: { thread: { OR: [{ botId }, { memberBotId: botId }] }, role: "user" },
        select: { threadId: true, blocks: true },
      })
    )
      .filter((message) => JSON.stringify(message.blocks).includes(text))
      .map((message) => message.threadId);
  /** A finished turn in a chat, saying `text`, mirrored to chat apps as the app does. */
  const replyIn = async (threadId: string, userId: string, text: string) => {
    const owner = { spaceId, threadId, botId, userId };
    const task = await system.task.create({ data: { ...owner, prompt: "work", status: "done" } });
    const run = await system.run.create({
      data: { ...owner, taskId: task.id, trigger: "messaging", status: "running" },
    });
    await system.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId,
        role: "bot",
        runId: run.id,
        blocks: [{ kind: "text", text }],
      }),
    );
    await system.run.update({ where: { id: run.id }, data: { status: "completed" } });
    await delivery.deliverRun(run.id);
    return run.id;
  };
  /** A bot switches between shared and private chats only while nothing runs on it. */
  const finishTurns = () =>
    system.run.updateMany({ where: { botId }, data: { status: "completed" } });
  /** Which identities a reply was recorded for. */
  const recipientsOf = async (text: string) =>
    (
      await system.messagingOutbound.findMany({
        where: { identityId: { not: null } },
        select: { identityId: true, body: true },
      })
    )
      .filter((row) => row.body === text)
      .map((row) => row.identityId);

  beforeAll(async () => {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 4 });
    system = asSystem(owner.prisma);
    db = app.prisma;
    const createdAt = new Date();
    await system.organization.create({
      data: { id: organizationId, name: "Team", slug: organizationId, createdAt },
    });
    const people = [
      [alice, "owner"],
      [bob, "member"],
      [carol, "member"],
    ] as const;
    for (const [userId, role] of people) {
      await system.user.create({
        data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: true },
      });
      await system.member.create({
        data: { id: `${userId}-member`, organizationId, userId, role, createdAt },
      });
    }
    await system.space.create({ data: { id: spaceId, organizationId, name: "Team" } });
    for (const [userId, role] of people) {
      await system.spaceMember.upsert({
        where: { spaceId_userId: { spaceId, userId } },
        create: { id: `${userId}-space`, spaceId, organizationId, userId, role, createdAt },
        update: { role },
      });
    }
    await system.bot.create({
      data: {
        id: botId,
        spaceId,
        userId: alice,
        name: "Scout",
        color: "#000",
        conversationMode: "private",
      },
    });
    sharedThreadId = (await system.thread.create({ data: { spaceId, botId, userId: alice } })).id;
    await system.messagingInstallation.create({
      data: {
        id: installationId,
        provider: "slack",
        workspaceId,
        workspaceName: "Team",
        spaceId,
        userId: alice,
        botId,
        ciphertext: "sealed",
      },
    });

    const events = createThreadEvents(db);
    delivery = new MessagingDelivery({
      prisma: db,
      messaging: { platforms: () => [] } as never,
      events,
      jobs,
      artifacts: { get: vi.fn() },
    });
    // Recorded rows are what this suite checks; nothing is sent to a provider.
    vi.spyOn(delivery, "send").mockResolvedValue(undefined);
    const handler = createMessagingInboundHandler({
      prisma: db,
      events,
      jobs,
      delivery,
      sandbox: {} as never,
      provision: vi.fn(),
      openSignup: false,
    });
    inbound = (event) => runAsSystem("test inbound", () => handler(event));
  });

  afterAll(async () => {
    if (!owner) return;
    await system.messagingIdentity.deleteMany({ where: { spaceId } });
    await system.messagingLinkCode.deleteMany({ where: { spaceId } });
    await system.space.deleteMany({ where: { id: spaceId } });
    await system.user.deleteMany({ where: { id: { in: [alice, bob, carol] } } });
    await system.organization.deleteMany({ where: { id: organizationId } });
    await owner.prisma.$disconnect();
    await owner.pool.end();
    await app.prisma.$disconnect();
    await app.pool.end();
  });

  it("links each member's own chat app to their own private chat, and replies reach only them", async () => {
    const status = await as(bob).messaging.status({ includeLinkableBots: true });
    expect(status.linkableBots?.map((bot) => bot.id)).toContain(botId);
    // Only their own bot can answer for a workspace someone connects.
    expect(status.hasWorkspaceBot).toBe(false);

    const issued = await link(bob, address(bob));
    // The chats it reaches are Bob's alone, so there is no shared-Space warning.
    expect(issued.shared).toBeUndefined();
    await link(alice, address(alice));
    const bobIdentity = await identityOf("telegram", address(bob));
    const aliceIdentity = await identityOf("telegram", address(alice));
    expect(bobIdentity).toMatchObject({ botId, userId: bob });
    expect(aliceIdentity).toMatchObject({ botId, userId: alice });
    // One link per member: a second code for the same bot is refused.
    await expect(as(bob).messaging.link.start({ botId })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });

    await inbound(directMessage(address(bob), "bob's travel plans"));
    await inbound(directMessage(address(alice), "alice's travel plans"));
    const bobChat = await privateChatOf(bob);
    const aliceChat = await privateChatOf(alice);
    expect(await chatsReachedBy("bob's travel plans")).toEqual([bobChat.id]);
    expect(await chatsReachedBy("alice's travel plans")).toEqual([aliceChat.id]);

    await replyIn(bobChat.id, bob, "for bob only");
    await replyIn(aliceChat.id, alice, "for alice only");
    await replyIn(sharedThreadId, alice, "from the shared chat");
    expect(await recipientsOf("for bob only")).toEqual([bobIdentity!.id]);
    expect(await recipientsOf("for alice only")).toEqual([aliceIdentity!.id]);
    // A private bot's shared chat belongs to no one's chat app.
    expect(await recipientsOf("from the shared chat")).toEqual([]);
    // A turn by someone else in a member's chat never reaches that member's chat app either.
    await replyIn(bobChat.id, alice, "not bob's turn");
    expect(await recipientsOf("not bob's turn")).toEqual([]);
  });

  it("routes each sender's DM to a connected workspace's app into their own private chat", async () => {
    // An unlinked sender is not delivered: the link code is how they join.
    await inbound(directMessage(workspaceAddress(carol), "carol before linking", true));
    expect(await chatsReachedBy("carol before linking")).toEqual([]);
    expect(await identityOf("slack", workspaceAddress(carol))).toBeNull();

    await link(carol, workspaceAddress(carol), true);
    expect(await identityOf("slack", workspaceAddress(carol))).toMatchObject({
      botId,
      userId: carol,
      installationId,
    });
    await inbound(directMessage(workspaceAddress(carol), "carol's workspace note", true));
    const carolChat = await privateChatOf(carol);
    expect(await chatsReachedBy("carol's workspace note")).toEqual([carolChat.id]);
    await replyIn(carolChat.id, carol, "for carol only");
    const carolIdentity = await identityOf("slack", workspaceAddress(carol));
    expect(await recipientsOf("for carol only")).toEqual([carolIdentity!.id]);
  });

  it("keeps group chats out of a private bot", async () => {
    await inbound({
      ...directMessage(address(bob), "hello group"),
      isDirect: false,
      threadId: group,
      channelName: "Friends",
      participants: [address(bob), address(alice)],
    });
    const channel = await system.messagingChannel.findUniqueOrThrow({ where: { threadId: group } });
    // Nobody's chat app is asked to let the bot join, and the message reaches no chat.
    await expect(
      system.messagingOutbound.count({
        where: { idempotencyKey: { startsWith: `invite:${channel.id}:` } },
      }),
    ).resolves.toBe(0);
    expect(await chatsReachedBy("hello group")).toEqual([]);
  });

  it("keeps the owner's agent connections from members who linked a chat app", async () => {
    const connection = await system.agentConnection.create({
      data: { requesterBotId: `chatapp-peer-${suffix}`, targetBotId: botId, status: "pending" },
    });
    expect(await system.messagingIdentity.count({ where: { botId, userId: bob } })).toBe(1);
    await expect(as(bob).messaging.connections.list()).resolves.toEqual([]);
    await expect(
      as(bob).messaging.connections.respond({ connectionId: connection.id, accept: true }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      as(bob).messaging.connections.revoke({ connectionId: connection.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await as(alice).messaging.connections.list()).toHaveLength(1);
    await system.agentConnection.delete({ where: { id: connection.id } });
  });

  it("ends a member's links when they leave the Space, one made as they go too", async () => {
    // Carol links again while her removal runs: the link commits first, then the removal ends it.
    const linked = await system.messagingIdentity.findFirstOrThrow({
      where: { botId, userId: carol },
    });
    await system.messagingIdentity.delete({ where: { id: linked.id } });
    const issued = await as(carol).messaging.link.start({ botId });
    let removal: Promise<unknown> | undefined;
    let removalWaited = false;
    const request = {
      code: issued.code.replace("-", ""),
      provider: linked.provider,
      address: linked.address,
      dmThreadId: linked.dmThreadId,
      installationId: linked.installationId ?? undefined,
    };
    expect(await redeemMessagingLinkCode(system, request)).toBe("held");
    const redeemed = await redeemMessagingLinkCode(
      system,
      { ...request, confirmed: true },
      async (tx) => {
        if (removal) return;
        const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
        let settled = false;
        removal = runAsTenant(actor(alice), () =>
          removeSpaceMember(
            { prisma: db, jobs: { enqueueManyIn: async () => undefined } },
            { spaceId, userId: alice, memberUserId: carol },
          ),
        ).finally(() => {
          settled = true;
        });
        await vi.waitFor(
          async () => {
            const waiting = await system.$queryRaw<unknown[]>`
              SELECT pid FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND pg_blocking_pids(pid) @> ARRAY[${pid}::int]`;
            removalWaited ||= waiting.length > 0;
            if (!settled && !removalWaited) throw new Error("removal not waiting yet");
          },
          { timeout: 10_000 },
        );
      },
    );
    expect(redeemed).toMatchObject({ userId: carol, botId });
    await removal;
    expect(removalWaited).toBe(true);
    expect(await identityOf("slack", workspaceAddress(carol))).toBeNull();
    await inbound(directMessage(workspaceAddress(carol), "carol after leaving", true));
    expect(await chatsReachedBy("carol after leaving")).toEqual([]);
  });

  it("ends members' links when the bot goes back to one shared chat", async () => {
    await finishTurns();
    await as(alice).bots.update({ botId, conversationMode: "shared" });
    expect(await identityOf("telegram", address(bob))).toBeNull();
    expect(await identityOf("telegram", address(alice))).toMatchObject({ botId, userId: alice });
    // A member can no longer link a shared bot that is not theirs.
    await expect(as(bob).messaging.link.start({ botId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    await inbound(directMessage(address(bob), "bob after shared"));
    expect(await chatsReachedBy("bob after shared")).toEqual([]);
    await inbound(directMessage(address(alice), "alice after shared"));
    expect(await chatsReachedBy("alice after shared")).toEqual([sharedThreadId]);

    // The group a private bot stayed out of now asks its owner to let the bot join.
    await inbound({
      ...directMessage(address(alice), "group after shared"),
      isDirect: false,
      threadId: group,
      channelName: "Friends",
      participants: [address(bob), address(alice)],
    });
    const channel = await system.messagingChannel.findUniqueOrThrow({ where: { threadId: group } });
    await expect(
      system.messagingOutbound.count({
        where: { idempotencyKey: { startsWith: `invite:${channel.id}:` } },
      }),
    ).resolves.toBe(1);
  });

  it("refuses a member's code redeemed after the bot went back to shared", async () => {
    await finishTurns();
    await as(alice).bots.update({ botId, conversationMode: "private" });
    const issued = await as(bob).messaging.link.start({ botId });
    await as(alice).bots.update({ botId, conversationMode: "shared" });
    await system.messagingLinkCode.create({
      data: {
        code: issued.code.replace("-", ""),
        userId: bob,
        spaceId,
        botId,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await inbound(directMessage(address(bob), issued.code));
    expect(await identityOf("telegram", address(bob))).toBeNull();
  });
});
