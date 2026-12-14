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
import { clearThreadCart, listThreadCart, setThreadCartItem } from "./thread-cart.js";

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
      await setThreadCartItem(prisma, threadId, { messageId: cards.id, index: 2, inCart: true });
      await setThreadCartItem(prisma, threadId, { messageId: cards.id, index: 0, inCart: true });
      await expect(
        setThreadCartItem(prisma, threadId, { messageId: cards.id, index: 3, inCart: true }),
      ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
      expect((await listThreadCart(prisma, threadId)).map((entry) => entry.item.title)).toEqual([
        "Tea",
        "Mug",
      ]);

      await setThreadCartItem(prisma, threadId, { messageId: cards.id, index: 2, inCart: false });
      expect((await listThreadCart(prisma, threadId)).map((entry) => entry.index)).toEqual([0]);

      await setThreadCartItem(prisma, threadId, { messageId: cards.id, index: 1, inCart: true });
      await clearThreadCart(prisma, threadId, [{ messageId: cards.id, index: 0 }]);
      expect((await listThreadCart(prisma, threadId)).map((entry) => entry.index)).toEqual([1]);
      await clearThreadCart(prisma, threadId);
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
    const stale = await system.message.create({
      data: {
        threadId,
        seq: 0,
        role: "bot",
        blocks: [{ kind: "products", items: [product("Mug"), product("Kettle")] }],
        cartItems: [0],
        cartedAt: new Date(Date.now() - 15 * 24 * 60 * 60_000),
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
      await setThreadCartItem(prisma, threadId, { messageId: stale.id, index: 1, inCart: true });
      expect((await listThreadCart(prisma, threadId)).map((entry) => entry.index)).toEqual([1]);
      await expect(
        setThreadCartItem(prisma, threadId, { messageId: foreign.id, index: 0, inCart: true }),
      ).rejects.toMatchObject({ kind: "NOT_FOUND" });
    });
  });
});
