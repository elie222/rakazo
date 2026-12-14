import { randomUUID } from "node:crypto";
import type { Actor, CartItem } from "@rakazo/contracts";
import { MessageBlock } from "@rakazo/contracts";
import { ClientError, messageProductItems, productBuyTarget } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  eligibleWaitingTextQuestion,
  readJsonColumn,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import * as z from "zod";
import { withoutPeerRunMessages } from "./thread-message-pages.js";
import type { ThreadTarget } from "./thread-target.js";

const retentionMs = 14 * 24 * 60 * 60_000;
const maxItems = 50;
const entriesSchema = z.array(
  z.object({ entryId: z.uuid(), index: z.number().int().nonnegative(), addedAt: z.number().int() }),
);
const selection = { id: true, runId: true, blocks: true, cartEntries: true } as const;
type CartRow = Prisma.MessageGetPayload<{ select: typeof selection }>;

function productItems(row: CartRow) {
  const blocks = MessageBlock.array().safeParse(storedMessageBlocks(row));
  return blocks.success ? messageProductItems(blocks.data) : [];
}

function entries(row: Pick<CartRow, "id" | "cartEntries">, after: number) {
  return readJsonColumn(
    entriesSchema,
    row.cartEntries,
    { table: "messages", column: "cartEntries", id: row.id },
    "reject",
  ).filter((entry) => entry.addedAt > after);
}

function entryData(cartEntries: z.infer<typeof entriesSchema>) {
  const last = cartEntries.at(-1);
  return { cartEntries, cartedAt: last ? new Date(last.addedAt) : null };
}

async function readCart(
  prisma: Prisma.TransactionClient,
  threadId: string,
  after: number,
): Promise<CartItem[]> {
  const rows = await prisma.message.findMany({
    where: { threadId, cartedAt: { gt: new Date(after) } },
    orderBy: { seq: "asc" },
    select: selection,
  });
  const visible = await withoutPeerRunMessages(prisma, rows);
  return visible
    .flatMap((row) => {
      const items = productItems(row);
      return entries(row, after).flatMap(({ entryId, index, addedAt }) => {
        const item = items[index];
        return item && productBuyTarget(item)
          ? [{ entryId, messageId: row.id, index, item, addedAt }]
          : [];
      });
    })
    .sort((a, b) => a.addedAt - b.addedAt)
    .slice(0, maxItems)
    .map(({ addedAt: _, ...item }) => item);
}

export function listThreadCart(prisma: PrismaClient, threadId: string) {
  return readCart(prisma, threadId, Date.now() - retentionMs);
}

export async function assertCartCheckoutTarget(
  prisma: PrismaClient,
  actor: Actor,
  target: ThreadTarget,
  checkout: { botId?: string },
) {
  const botId = target.kind === "bot" ? target.botId : checkout.botId;
  if (!botId || (target.kind === "group" && !target.memberBotIds.includes(botId)))
    throw new ClientError("CONFLICT", "Mention one bot in the group before checking out.");
  const waiting = await prisma.run.findMany({
    where: { threadId: target.threadId, botId, status: "waiting_input", userId: actor.userId },
    select: { id: true },
  });
  for (const run of waiting) {
    if (
      await eligibleWaitingTextQuestion(prisma, {
        spaceId: actor.spaceId,
        threadId: target.threadId,
        answeredByUserId: actor.userId,
        runId: run.id,
      })
    )
      throw new ClientError("CONFLICT", "Answer the pending question before checking out.");
  }
}

export async function setThreadCartItem(
  prisma: PrismaClient,
  threadId: string,
  input: { messageId: string; index: number; inCart: boolean },
) {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR NO KEY UPDATE`;
    const now = Date.now();
    const after = now - retentionMs;
    const where = { id: input.messageId, threadId };
    const row = await tx.message.findFirst({ where, select: selection });
    if (!row || (await withoutPeerRunMessages(tx, [row])).length === 0)
      throw new ClientError("NOT_FOUND", "Message not found.");
    const current = entries(row, after);
    if (!input.inCart) {
      await tx.message.update({
        where,
        data: entryData(current.filter(({ index }) => index !== input.index)),
      });
      return;
    }
    const item = productItems(row)[input.index];
    if (!item || !productBuyTarget(item))
      throw new ClientError("BAD_REQUEST", "This item can't be added to the cart.");
    if (current.some(({ index }) => index === input.index)) return;
    if ((await readCart(tx, threadId, after)).length >= maxItems)
      throw new ClientError("CONFLICT", "Remove an item from the cart before adding another.");
    await tx.message.update({
      where,
      data: entryData([...current, { index: input.index, entryId: randomUUID(), addedAt: now }]),
    });
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
}

export async function clearThreadCart(prisma: PrismaClient, threadId: string, only?: string[]) {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR NO KEY UPDATE`;
    if (!only) {
      await tx.message.updateMany({
        where: { threadId, cartedAt: { not: null } },
        data: entryData([]),
      });
      return;
    }
    const after = Date.now() - retentionMs;
    const removed = new Set(only);
    const rows = await tx.message.findMany({
      where: { threadId, cartedAt: { gt: new Date(after) } },
      select: { id: true, cartEntries: true },
    });
    for (const row of rows) {
      const current = entries(row, after);
      const rest = current.filter(({ entryId }) => !removed.has(entryId));
      if (rest.length !== current.length)
        await tx.message.update({ where: { id: row.id }, data: entryData(rest) });
    }
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
}
