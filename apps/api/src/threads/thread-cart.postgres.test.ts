import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  addThreadCartItem,
  assertCartCheckoutTarget,
  clearThreadCart,
  listThreadCart,
} from "./thread-cart.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

const product = (title: string, extra: Record<string, string> = {}) => ({
  title,
  href: `https://shop.example.test/${title.toLowerCase()}`,
  images: ["https://images.example.test/item.png"],
  ...extra,
});

describe.skipIf(!enabled)("chat cart (PostgreSQL)", () => {
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;
  let identity: Awaited<ReturnType<typeof provisionMessagingIdentity>>;

  beforeAll(() => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
  });

  afterAll(async () => {
    await close?.();
  });

  beforeEach(async () => {
    identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider: "test", address: `cart-${randomUUID()}` }),
    );
  });

  afterEach(async () => {
    const { spaceId, userId } = identity;
    await system.messagingIdentity.deleteMany({ where: { userId } });
    await system.organization.deleteMany({ where: { id: spaceId } });
    await system.user.deleteMany({ where: { id: userId } });
  });

  it("names items by their position across a message's product cards and drops ordered ones", async () => {
    const { spaceId, userId, threadId } = identity;
    const cards = await system.message.create({
      data: {
        threadId,
        seq: 0,
        role: "bot",
        blocks: [
          { kind: "products", items: [product("Mug"), product("Kettle")] },
          { kind: "text", text: "Also:" },
          {
            kind: "products",
            items: [product("Tea"), product("Lid", { orderHref: "https://shop.example.test/o/1" })],
          },
        ],
      },
    });

    await runAsTenant({ spaceId, userId }, async () => {
      await addThreadCartItem(prisma, threadId, { messageId: cards.id, index: 2 });
      await addThreadCartItem(prisma, threadId, { messageId: cards.id, index: 0 });
      await expect(
        addThreadCartItem(prisma, threadId, { messageId: cards.id, index: 3 }),
      ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
      expect((await listThreadCart(prisma, threadId)).map((entry) => entry.item.title)).toEqual([
        "Tea",
        "Mug",
      ]);

      const [tea] = await listThreadCart(prisma, threadId);
      await clearThreadCart(prisma, threadId, [tea!.entryId]);
      expect((await listThreadCart(prisma, threadId)).map((entry) => entry.index)).toEqual([0]);

      await addThreadCartItem(prisma, threadId, { messageId: cards.id, index: 1 });
      const [mug] = await listThreadCart(prisma, threadId);
      await clearThreadCart(prisma, threadId, [mug!.entryId]);
      expect((await listThreadCart(prisma, threadId)).map((entry) => entry.index)).toEqual([1]);
      await clearThreadCart(
        prisma,
        threadId,
        (await listThreadCart(prisma, threadId)).map((entry) => entry.entryId),
      );
      await expect(listThreadCart(prisma, threadId)).resolves.toEqual([]);
    });
  });

  it("forgets items added more than 14 days ago and refuses other chats' cards", async () => {
    const { spaceId, userId, threadId } = identity;
    const otherBot = await system.bot.create({
      data: {
        spaceId,
        userId,
        name: "Other bot",
        color: "primary",
        thread: { create: { spaceId, userId } },
      },
      select: { thread: { select: { id: true } } },
    });
    const staleTime = Date.now() - 15 * 24 * 60 * 60_000;
    const stale = await system.message.create({
      data: {
        threadId,
        seq: 0,
        role: "bot",
        blocks: [{ kind: "products", items: [product("Mug"), product("Kettle")] }],
        cartEntries: [{ index: 0, entryId: randomUUID(), addedAt: staleTime }],
        cartedAt: new Date(staleTime),
      },
    });
    const foreign = await system.message.create({
      data: {
        threadId: otherBot.thread!.id,
        seq: 0,
        role: "bot",
        blocks: [{ kind: "products", items: [product("Tea")] }],
      },
    });

    await runAsTenant({ spaceId, userId }, async () => {
      await expect(listThreadCart(prisma, threadId)).resolves.toEqual([]);
      await addThreadCartItem(prisma, threadId, { messageId: stale.id, index: 1 });
      expect((await listThreadCart(prisma, threadId)).map((entry) => entry.index)).toEqual([1]);
      // The indexed message time is fresh but its entries have independent retention.
      const [fresh] = await listThreadCart(prisma, threadId);
      await system.message.update({
        where: { id: stale.id },
        data: {
          cartEntries: [
            { index: 0, entryId: randomUUID(), addedAt: staleTime },
            { index: 1, entryId: fresh!.entryId, addedAt: Date.now() },
          ],
        },
      });
      expect(await listThreadCart(prisma, threadId)).toEqual([fresh]);
      await expect(
        addThreadCartItem(prisma, threadId, { messageId: foreign.id, index: 0 }),
      ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    });
  });

  it("does not clear a later addition of the same item", async () => {
    const { spaceId, userId, threadId } = identity;
    const { id: messageId } = await system.message.create({
      data: {
        threadId,
        seq: 0,
        role: "bot",
        blocks: [{ kind: "products", items: [product("Tea")] }],
      },
    });
    await runAsTenant({ spaceId, userId }, async () => {
      const add = () => addThreadCartItem(prisma, threadId, { messageId, index: 0 });
      await add();
      const [shown] = await listThreadCart(prisma, threadId);
      await clearThreadCart(prisma, threadId, [shown!.entryId]);
      await add();
      await clearThreadCart(prisma, threadId, [shown!.entryId]);
      const [current] = await listThreadCart(prisma, threadId);
      expect(current).toMatchObject({ messageId, index: 0 });
      expect(current!.entryId).not.toBe(shown!.entryId);
    });
  });

  it("allows checkout to one addressed member unless its current question would consume the draft", async () => {
    const { spaceId, userId, botId, threadId } = identity;
    const data = { spaceId, userId, botId, threadId, status: "waiting_input" };
    const task = await system.task.create({ data: { ...data, prompt: "Ask" } });
    const run = await system.run.create({ data: { ...data, taskId: task.id, trigger: "user" } });
    await system.message.create({
      data: {
        threadId,
        seq: 0,
        runId: run.id,
        role: "bot",
        blocks: [{ kind: "ask", text: "When?", status: "pending" }],
      },
    });
    const target = {
      kind: "group" as const,
      threadId,
      groupId: "group",
      members: [],
      groupName: "Group",
      memberBotIds: [botId, "other"],
    };
    await runAsTenant({ spaceId, userId }, async () => {
      const check = (addressed?: string) =>
        assertCartCheckoutTarget(
          prisma,
          { userId, spaceId, email: "member@example.test", isDeploymentOwner: false },
          target,
          { botId: addressed },
        );
      await expect(check()).rejects.toMatchObject({ kind: "CONFLICT" });
      await expect(check("not-a-member")).rejects.toMatchObject({ kind: "CONFLICT" });
      await expect(check(botId)).rejects.toMatchObject({ kind: "CONFLICT" });
      await expect(check("other")).resolves.toBeUndefined();
      await system.message.create({
        data: { threadId, seq: 1, role: "bot", blocks: [{ kind: "text", text: "New topic." }] },
      });
      await expect(check(botId)).resolves.toBeUndefined();
    });
  });
});
