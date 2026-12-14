import type { CartItem, ProductItem } from "@rakazo/contracts";
import { MessageBlock } from "@rakazo/contracts";
import { ClientError, productBuyTarget } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { storedMessageBlocks, THREAD_LOCK_TRANSACTION_OPTIONS } from "@rakazo/db";
import { withoutPeerRunMessages } from "./thread-message-pages.js";

const retentionMs = 14 * 24 * 60 * 60_000;
const maxItems = 50;
const cartSelection = {
  id: true,
  runId: true,
  blocks: true,
  cartItems: true,
  cartedAt: true,
} as const;

type CartRow = Prisma.MessageGetPayload<{ select: typeof cartSelection }>;

/** Every product card item in the message, in order: a cart position indexes this list. */
function productItems(row: CartRow): ProductItem[] {
  const blocks = MessageBlock.array().safeParse(storedMessageBlocks(row));
  if (!blocks.success) return [];
  return blocks.data.flatMap((block) => (block.kind === "products" ? block.items : []));
}

/** Items still buyable: one the bot has since marked ordered leaves the cart. */
function cartItemsOf(row: CartRow): CartItem[] {
  const items = productItems(row);
  return row.cartItems.flatMap((index) => {
    const item = items[index];
    return item && productBuyTarget(item) ? [{ messageId: row.id, index, item }] : [];
  });
}

const cutoff = (now: Date) => new Date(now.getTime() - retentionMs);

async function readCart(prisma: Prisma.TransactionClient | PrismaClient, threadId: string) {
  const rows = await prisma.message.findMany({
    where: { threadId, cartedAt: { gt: cutoff(new Date()) } },
    orderBy: [{ cartedAt: "asc" }, { seq: "asc" }],
    take: maxItems,
    select: cartSelection,
  });
  const visible = await withoutPeerRunMessages(prisma, rows);
  return visible.flatMap(cartItemsOf).slice(0, maxItems);
}

export function listThreadCart(prisma: PrismaClient, threadId: string) {
  return readCart(prisma, threadId);
}

export async function setThreadCartItem(
  prisma: PrismaClient,
  threadId: string,
  input: { messageId: string; index: number; inCart: boolean },
) {
  await prisma.$transaction(async (tx) => {
    // Serialize the limit check with other cart writes in this thread and with clearing it.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR NO KEY UPDATE`;
    const now = new Date();
    const where = { id: input.messageId, threadId };
    const row = await tx.message.findFirst({ where, select: cartSelection });
    if (!row || (await withoutPeerRunMessages(tx, [row])).length === 0)
      throw new ClientError("NOT_FOUND", "Message not found.");
    const current = row.cartedAt && row.cartedAt > cutoff(now) ? row.cartItems : [];
    if (!input.inCart) {
      const rest = current.filter((index) => index !== input.index);
      await tx.message.updateMany({
        where,
        data: { cartItems: rest, cartedAt: rest.length ? row.cartedAt : null },
      });
      return;
    }
    if (current.includes(input.index)) return;
    const item = productItems(row)[input.index];
    if (!item || !productBuyTarget(item))
      throw new ClientError("BAD_REQUEST", "This item can't be added to the cart.");
    if ((await readCart(tx, threadId)).length >= maxItems)
      throw new ClientError("CONFLICT", "Remove an item from the cart before adding another.");
    await tx.message.updateMany({
      where,
      data: { cartItems: [...current, input.index], cartedAt: now },
    });
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
}

/** Empties the cart, or removes only the named items so one added meanwhile stays. */
export async function clearThreadCart(
  prisma: PrismaClient,
  threadId: string,
  only?: ReadonlyArray<{ messageId: string; index: number }>,
) {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR NO KEY UPDATE`;
    if (!only) {
      await tx.message.updateMany({
        where: { threadId, cartedAt: { not: null } },
        data: { cartItems: [], cartedAt: null },
      });
      return;
    }
    const rows = await tx.message.findMany({
      where: { threadId, id: { in: [...new Set(only.map((item) => item.messageId))] } },
      select: { id: true, cartItems: true, cartedAt: true },
    });
    for (const row of rows) {
      const removed = new Set(
        only.filter((item) => item.messageId === row.id).map((item) => item.index),
      );
      const rest = row.cartItems.filter((index) => !removed.has(index));
      await tx.message.update({
        where: { id: row.id },
        data: { cartItems: rest, cartedAt: rest.length ? row.cartedAt : null },
      });
    }
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
}
