import { createHmac, hkdfSync } from "node:crypto";
import { runAsSystem } from "../database/row-security.js";
import { contentEncryptionOf } from "../encryption/content-encryption.js";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";

export const ROUTINE_ITEM_BATCH_SIZE = 50;
export const ROUTINE_ITEM_PREVIEW_SIZE = 10;
export const ROUTINE_ITEM_KEY_BYTES = 256;

export type RoutineItemNote =
  | { key: string; decision: "skipped" }
  | { key: string; decision: "reported"; replyExcerpt: string };

export type RoutineItemScope = {
  routineId: string;
  userId: string;
  spaceId: string;
  botId: string;
};

const cutoff = (now: Date) => new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
const itemId = (indexKey: Uint8Array, routineId: string, key: string) =>
  createHmac("sha256", indexKey).update(routineId).update("\0").update(key).digest("hex");

async function routineItemIndexKey(db: Prisma.TransactionClient, spaceId: string) {
  const ring = contentEncryptionOf(db)?.ring;
  if (!ring) throw new Error("Routine item index requires the Space key ring");
  // The first Space key stays through rotation. The index must keep matching when
  // a newer key encrypts the item text, including during Space transfers.
  const [original] = await ring.all(spaceId);
  if (!original) return undefined;
  return Buffer.from(hkdfSync("sha256", original.key, "", "rakazo/routine-items/v1", 32));
}

function routineWhere({ routineId, spaceId, botId, userId }: RoutineItemScope) {
  return { id: routineId, spaceId, botId, userId, rememberItems: true, computerPromptHash: null };
}

export async function readRoutineItems(
  db: PrismaClient,
  scope: RoutineItemScope,
  now: Date,
  keys?: readonly string[],
) {
  const indexKey = keys ? await routineItemIndexKey(db, scope.spaceId) : undefined;
  if (keys && !indexKey) return [];
  const rows = await db.routineItem.findMany({
    where: {
      routineId: scope.routineId,
      spaceId: scope.spaceId,
      userId: scope.userId,
      routine: routineWhere(scope),
      decidedAt: { gt: cutoff(now) },
      ...(keys && indexKey
        ? { id: { in: keys.map((key) => itemId(indexKey, scope.routineId, key)) } }
        : {}),
    },
    orderBy: [{ decidedAt: "desc" }, { id: "asc" }],
    take: keys ? ROUTINE_ITEM_BATCH_SIZE : ROUTINE_ITEM_PREVIEW_SIZE,
    select: { itemKey: true, decision: true, decidedAt: true },
  });
  return rows.map(({ itemKey, decision, decidedAt }) => ({
    key: itemKey,
    decision,
    at: decidedAt.toISOString(),
  }));
}

/** Take the routine before the thread, in the same order as the routine scheduler. */
export async function lockRoutineItemScope(tx: Prisma.TransactionClient, runId: string) {
  const run = await tx.run.findUnique({
    where: { id: runId },
    select: {
      trigger: true,
      routineId: true,
      spaceId: true,
      userId: true,
      botId: true,
      thread: { select: { botId: true, groupId: true, externalConversationId: true } },
    },
  });
  if (
    !run?.routineId ||
    run.trigger !== "routine" ||
    run.thread.botId !== run.botId ||
    run.thread.groupId ||
    run.thread.externalConversationId
  )
    return;
  const { routineId, spaceId, userId, botId } = run;
  // Serialize short writes with edits and transfers of this one routine.
  const [routine] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM routines WHERE id = ${routineId} AND "spaceId" = ${spaceId}
      AND "userId" = ${userId} AND "botId" = ${botId}
      AND "rememberItems" AND "computerPromptHash" IS NULL
    FOR UPDATE
  `;
  if (routine) return { routineId, spaceId, userId, botId };
}

/** Persist staged decisions after the run's finalization fence wins. */
export async function finalizeRoutineItems(
  tx: Prisma.TransactionClient,
  { routineId, spaceId, userId }: RoutineItemScope,
  notes: readonly RoutineItemNote[],
  now: Date,
) {
  const ring = contentEncryptionOf(tx)?.ring;
  // Key creation also works when the operator has disabled new content encryption.
  await ring?.current(spaceId);
  const indexKey = await routineItemIndexKey(tx, spaceId);
  if (!indexKey) throw new Error("Routine item index key is missing");
  const data = notes.map(({ key, decision }) => ({
    id: itemId(indexKey, routineId, key),
    routineId,
    spaceId,
    userId,
    itemKey: key,
    decision,
    decidedAt: now,
  }));
  // Forget expired matches and allow a skipped item to become reported. Existing live
  // duplicates retain their original timestamp.
  await tx.routineItem.deleteMany({
    where: {
      routineId,
      spaceId,
      userId,
      id: { in: data.map(({ id }) => id) },
      decidedAt: { lte: cutoff(now) },
    },
  });
  const reported = data.filter(({ decision }) => decision === "reported").map(({ id }) => id);
  if (reported.length > 0)
    await tx.routineItem.updateMany({
      where: { routineId, spaceId, userId, id: { in: reported }, decision: "skipped" },
      data: { decision: "reported", decidedAt: now },
    });
  await tx.routineItem.createMany({ data, skipDuplicates: true });
}

export function pruneRoutineItems(db: PrismaClient, now: Date) {
  return runAsSystem(
    "prune routine items",
    () =>
      db.$executeRaw`
      DELETE FROM routine_items
      WHERE id IN (
        SELECT id FROM routine_items WHERE "decidedAt" <= ${cutoff(now)}
        ORDER BY "decidedAt", id LIMIT 500 FOR UPDATE SKIP LOCKED
      )
    `,
  );
}
