import { createHmac, hkdfSync } from "node:crypto";
import type { MessageBlock, RoutineRunCursor, RoutineSkippedEvents } from "@rakazo/contracts";
import { ROUTINE_HISTORY_PAGE_SIZE } from "@rakazo/contracts";
import { sliceWellFormed } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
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

/** Keeps skipped events apart from remembered items, whose id is only a digest. */
const SKIPPED_EVENT_ID_PREFIX = "event:";

const cutoff = (now: Date) => new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
const itemId = (indexKey: Uint8Array, routineId: string, key: string) =>
  createHmac("sha256", indexKey).update(routineId).update("\0").update(key).digest("hex");

async function routineItemIndexKey(db: PrismaClient, spaceId: string, create = false) {
  const ring = contentEncryptionOf(db)?.ring;
  if (!ring) throw new Error("Routine item index requires the Space key ring");
  // The first Space key stays through rotation. The index must keep matching when
  // a newer key encrypts the item text, including during Space transfers.
  let [original] = await ring.all(spaceId);
  if (!original && create) {
    await ring.current(spaceId);
    [original] = await ring.all(spaceId);
  }
  if (!original) return undefined;
  return Buffer.from(hkdfSync("sha256", original.key, "", "rakazo/routine-items/v1", 32));
}

function routineWhere({ routineId, spaceId, botId, userId }: RoutineItemScope) {
  return { id: routineId, spaceId, botId, userId, rememberItems: true };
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
      NOT: { id: { startsWith: SKIPPED_EVENT_ID_PREFIX } },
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

type SkippedEventScope = Omit<RoutineItemScope, "botId">;

/** Long enough to reach the message behind an event's ids and metadata. */
const SKIPPED_EVENT_TEXT_MAX = 4_000;
const skippedEventId = (indexKey: Uint8Array, routineId: string, key: string) =>
  `${SKIPPED_EVENT_ID_PREFIX}${itemId(indexKey, routineId, key)}`;

/** Whether the routine already skipped this event. */
export async function skippedEventBefore(
  db: PrismaClient,
  { routineId, spaceId, userId }: SkippedEventScope,
  key: string,
): Promise<boolean> {
  const indexKey = await routineItemIndexKey(db, spaceId);
  if (!indexKey) return false;
  const id = skippedEventId(indexKey, routineId, key);
  const row = await db.routineItem.findFirst({
    where: { id, routineId, spaceId, userId },
    select: { id: true },
  });
  return row !== null;
}

/** Save an event that did not fit the routine's description, once, by the start of its text. */
export async function recordSkippedEvent(
  db: PrismaClient,
  { routineId, spaceId, userId }: SkippedEventScope,
  event: { key: string; text: string },
  now: Date,
) {
  const indexKey = await routineItemIndexKey(db, spaceId, true);
  if (!indexKey) throw new Error("Routine item index key is unavailable");
  const text = event.text.trim();
  await db.routineItem.createMany({
    data: {
      id: skippedEventId(indexKey, routineId, event.key),
      routineId,
      spaceId,
      userId,
      itemKey:
        text.length > SKIPPED_EVENT_TEXT_MAX
          ? `${sliceWellFormed(text, SKIPPED_EVENT_TEXT_MAX)}…`
          : text,
      decision: "skipped",
      decidedAt: now,
    },
    skipDuplicates: true,
  });
}

/** A page of the events the routine skipped, newest first, for its owner. */
export async function listSkippedEvents(
  db: PrismaClient,
  { routineId, spaceId, userId }: SkippedEventScope,
  now: Date,
  before?: RoutineRunCursor,
): Promise<RoutineSkippedEvents> {
  const at = before && new Date(before.createdAt);
  const rows = await db.routineItem.findMany({
    where: {
      routineId,
      spaceId,
      userId,
      id: { startsWith: SKIPPED_EVENT_ID_PREFIX },
      decidedAt: { gt: cutoff(now) },
      ...(before
        ? { OR: [{ decidedAt: { lt: at } }, { decidedAt: at, id: { gt: before.id } }] }
        : {}),
    },
    orderBy: [{ decidedAt: "desc" }, { id: "asc" }],
    take: ROUTINE_HISTORY_PAGE_SIZE + 1,
    select: { id: true, itemKey: true, decidedAt: true },
  });
  const events = rows.slice(0, ROUTINE_HISTORY_PAGE_SIZE).map(({ id, itemKey, decidedAt }) => ({
    id,
    text: itemKey,
    at: decidedAt.toISOString(),
  }));
  const last = events.at(-1);
  return {
    events,
    nextCursor: rows.length > events.length && last ? { id: last.id, createdAt: last.at } : null,
  };
}

type PreparedRoutineItems = { indexKey: Uint8Array; notes: readonly RoutineItemNote[] };

/** A key-provider outage should not prevent the routine from saving its reply. */
export async function prepareRoutineItemCommit(
  db: PrismaClient,
  spaceId: string,
  notes: readonly RoutineItemNote[] | undefined,
): Promise<PreparedRoutineItems | undefined> {
  if (!notes?.length) return;
  const indexKey = await bestEffort(
    "load routine item index key",
    routineItemIndexKey(db, spaceId, true),
  );
  if (indexKey) return { indexKey, notes };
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
      thread: {
        select: { botId: true, memberBotId: true, groupId: true, externalConversationId: true },
      },
    },
  });
  if (
    !run?.routineId ||
    run.trigger !== "routine" ||
    // The bot's own chat: its shared one or a member's private one.
    (run.thread.botId ?? run.thread.memberBotId) !== run.botId ||
    run.thread.groupId ||
    run.thread.externalConversationId
  )
    return;
  const { routineId, spaceId, userId, botId } = run;
  // Serialize short writes with edits and transfers of this one routine.
  const [routine] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM routines WHERE id = ${routineId} AND "spaceId" = ${spaceId}
      AND "userId" = ${userId} AND "botId" = ${botId}
      AND "rememberItems"
    FOR UPDATE
  `;
  if (routine) return { routineId, spaceId, userId, botId };
}

/** Persist staged decisions after the run's finalization fence wins. */
export async function finalizeRoutineItems(
  tx: Prisma.TransactionClient,
  { routineId, spaceId, userId }: RoutineItemScope,
  prepared: PreparedRoutineItems,
  replyBlocks: readonly MessageBlock[],
  now: Date,
) {
  const { indexKey } = prepared;
  const notes = prepared.notes.filter(
    (note) =>
      note.decision === "skipped" ||
      (note.replyExcerpt &&
        replyBlocks.some(
          (block) => block.kind === "text" && block.text.includes(note.replyExcerpt),
        )),
  );
  if (!notes.length) return;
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

const ROUTINE_ITEM_PRUNE_BATCH_SIZE = 500;

export function pruneRoutineItems(db: PrismaClient, now: Date) {
  const expiresAt = cutoff(now);
  return runAsSystem("prune routine items", async () => {
    let total = 0;
    for (;;) {
      const removed = await db.$executeRaw`
        DELETE FROM routine_items
        WHERE id IN (
          SELECT id FROM routine_items WHERE "decidedAt" <= ${expiresAt}
          ORDER BY "decidedAt", id LIMIT ${ROUTINE_ITEM_PRUNE_BATCH_SIZE} FOR UPDATE SKIP LOCKED
        )
      `;
      total += removed;
      if (removed < ROUTINE_ITEM_PRUNE_BATCH_SIZE) return total;
    }
  });
}
