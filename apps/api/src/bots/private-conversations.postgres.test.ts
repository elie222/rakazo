import { randomBytes } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  createThreadEvents,
  createThreadMessageInTransaction,
  removeSpaceMember,
  runAsTenant,
} from "@rakazo/db";
import { MarkdownMemoryStore } from "@rakazo/memory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { deliverWebhookEvent } from "../webhooks/webhook-inbound.js";

// The runtime login applies row-level security as a deployment does; the owner login seeds.
const runtimeUrl = process.env.DATABASE_URL;
const migrationUrl = process.env.DATABASE_MIGRATION_URL;
const enabled =
  process.env.VERIFY_DATABASE && runtimeUrl && migrationUrl && runtimeUrl !== migrationUrl;

describe.skipIf(!enabled)("private chats per member (API, PostgreSQL)", () => {
  const suffix = randomBytes(4).toString("hex");
  const organizationId = `private-org-${suffix}`;
  const spaceId = `private-space-${suffix}`;
  const alice = `private-alice-${suffix}`;
  const bob = `private-bob-${suffix}`;
  const botId = `private-bot-${suffix}`;
  let owner: ReturnType<typeof createDb>;
  let app: ReturnType<typeof createDb>;
  let system: PrismaClient;
  let db: PrismaClient;
  let sharedThreadId: string;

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
      } as unknown as RouterDeps),
      { context: { actor: actor(userId) } },
    );
  const chatOf = async (userId: string) =>
    (await as(userId).bots.list()).find((bot) => bot.id === botId)?.threadId;
  const say = (threadId: string, userId: string, text: string) =>
    system.$transaction((tx) =>
      createThreadMessageInTransaction(tx, {
        threadId,
        role: "user",
        authorUserId: userId,
        blocks: [{ kind: "text", text }],
      }),
    );
  const texts = async (userId: string) => {
    const page = await as(userId).threads.messages({ botId });
    return page.messages.flatMap((message) =>
      message.blocks.flatMap((block) => (block.kind === "text" ? [block.text] : [])),
    );
  };
  const finds = async (userId: string, word: string) =>
    (await as(userId).search.query({ q: word })).hits.length > 0;
  const setMode = (userId: string, conversationMode: "shared" | "private") =>
    as(userId).bots.update({ botId, conversationMode });

  beforeAll(async () => {
    owner = createDb(migrationUrl!);
    app = createDb(runtimeUrl!, { poolMax: 4 });
    system = asSystem(owner.prisma);
    db = app.prisma;
    const createdAt = new Date();
    await system.organization.create({
      data: { id: organizationId, name: "Team", slug: organizationId, createdAt },
    });
    for (const [userId, role] of [
      [alice, "owner"],
      [bob, "member"],
    ] as const) {
      await system.user.create({
        data: { id: userId, name: userId, email: `${userId}@rakazo.test`, emailVerified: true },
      });
      await system.member.create({
        data: { id: `${userId}-member`, organizationId, userId, role, createdAt },
      });
    }
    await system.space.create({ data: { id: spaceId, organizationId, name: "Team" } });
    for (const [userId, role] of [
      [alice, "owner"],
      [bob, "member"],
    ] as const) {
      await system.spaceMember.upsert({
        where: { spaceId_userId: { spaceId, userId } },
        create: { id: `${userId}-space`, spaceId, organizationId, userId, role, createdAt },
        update: { role },
      });
    }
    await system.bot.create({
      data: { id: botId, spaceId, userId: alice, name: "Scout", color: "#000" },
    });
    sharedThreadId = (await system.thread.create({ data: { spaceId, botId, userId: alice } })).id;
  });

  afterAll(async () => {
    if (!owner) return;
    await system.space.deleteMany({ where: { id: spaceId } });
    await system.user.deleteMany({ where: { id: { in: [alice, bob] } } });
    await system.organization.deleteMany({ where: { id: organizationId } });
    await owner.prisma.$disconnect();
    await owner.pool.end();
    await app.prisma.$disconnect();
    await app.pool.end();
  });

  it("gives each member their own chat while private, and only the creator or owner switches", async () => {
    await say(sharedThreadId, alice, "shared kickoff");
    expect(await chatOf(alice)).toBe(sharedThreadId);
    expect(await chatOf(bob)).toBe(sharedThreadId);
    await expect(setMode(bob, "private")).rejects.toMatchObject({ code: "FORBIDDEN" });

    await setMode(alice, "private");
    const aliceChat = await chatOf(alice);
    const bobChat = await chatOf(bob);
    expect(new Set([aliceChat, bobChat, sharedThreadId]).size).toBe(3);
    await say(aliceChat!, alice, "alicesecret plans");
    await say(bobChat!, bob, "bobsecret plans");
    expect(await texts(alice)).toEqual(["alicesecret plans"]);
    expect(await texts(bob)).toEqual(["bobsecret plans"]);
    expect(await finds(alice, "bobsecret")).toBe(false);
    expect(await finds(bob, "alicesecret")).toBe(false);
    expect(await finds(bob, "bobsecret")).toBe(true);

    // Back to shared: both return to the one chat, and nobody's private words come with them.
    await setMode(alice, "shared");
    expect(await chatOf(bob)).toBe(sharedThreadId);
    expect(await texts(bob)).toEqual(["shared kickoff"]);
    expect(await finds(bob, "alicesecret")).toBe(false);
    expect(await finds(alice, "bobsecret")).toBe(false);
  });

  it("lets a member edit their own private memory but not the bot's", async () => {
    await setMode(alice, "private");
    const botDoc = await system.memoryDocument.create({
      data: {
        spaceId,
        botId,
        userId: alice,
        scope: "bot",
        path: "MEMORY.md",
        content: "team notes",
      },
    });
    await expect(
      as(bob).memory.update({ documentId: botDoc.id, content: "rewritten" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      as(alice).memory.update({ documentId: botDoc.id, content: "creator edit" }),
    ).resolves.toMatchObject({ content: "creator edit" });
    await setMode(alice, "shared");
  });

  it("delivers an event read before a switch to private into the creator's own chat", async () => {
    const before = { bot: { id: botId, spaceId, userId: alice }, threadId: sharedThreadId };
    await setMode(alice, "private");
    const jobs = { enqueue: vi.fn(async () => undefined) };
    const delivered = await runAsTenant(actor(alice), () =>
      deliverWebhookEvent({ prisma: db, events: createThreadEvents(db), jobs }, before, {
        prompt: "webhookcargo",
        routines: [],
        source: "webhook",
        ownerChat: true,
      }),
    );
    const landed = await system.message.findUniqueOrThrow({
      where: { id: delivered.messageId },
      select: { threadId: true },
    });
    expect(landed.threadId).toBe(await chatOf(alice));
    expect(await finds(bob, "webhookcargo")).toBe(false);
    await setMode(alice, "shared");
  });

  it("hands none of a removed member's private chat or memory to the owner", async () => {
    await setMode(alice, "private");
    const bobChat = (await chatOf(bob))!;
    await say(bobChat, bob, "bobdeparting notes");
    await system.memberMemoryDocument.create({
      data: { spaceId, botId, memberUserId: bob, path: "MEMORY.md", content: "bobmemory" },
    });
    await runAsTenant(actor(alice), () =>
      removeSpaceMember(db, { spaceId, userId: alice, memberUserId: bob }),
    );
    const thread = await system.thread.findUniqueOrThrow({
      where: { id: bobChat },
      select: { userId: true, memberUserId: true },
    });
    expect(thread).toEqual({ userId: bob, memberUserId: bob });
    expect(await chatOf(alice)).not.toBe(bobChat);
    expect(await finds(alice, "bobdeparting")).toBe(false);
    expect(await texts(alice)).not.toContain("bobdeparting notes");
    const aliceMemory = await as(alice).memory.list({ botId, scope: "member" });
    expect(aliceMemory.map((doc) => doc.content).join("\n")).not.toContain("bobmemory");
  });
});
