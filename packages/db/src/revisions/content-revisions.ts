import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "../database/client.js";

type ContentRevisionTargetKind = "skill" | "bot_instructions";

type ContentRevisionDb = Pick<PrismaClient, "contentRevision">;
type ContentRevisionTx = Pick<Prisma.TransactionClient, "contentRevision">;

type RecordContentRevisionInput = {
  id?: string;
  targetKind: ContentRevisionTargetKind;
  targetId: string;
  /** Relative file path within the target, or null for the main document. */
  path?: string | null;
  /** Text before the edit (null when a supporting file was newly created). */
  before: string | null;
  /** Text after the edit (null when a supporting file was removed). */
  after: string | null;
  spaceId?: string | null;
  organizationId?: string | null;
  userId?: string | null;
  memberUserId?: string | null;
  authorUserId?: string | null;
  authorBotId?: string | null;
  authorBotName?: string | null;
  reason?: string | null;
  sourceRunId?: string | null;
  sourceThreadId?: string | null;
  createdAt?: Date;
};

/**
 * Appends a revision row for a versioned text target. Callers hold the parent row lock so the
 * per-target monotonic revision number cannot collide. Skips no-op writes where before === after.
 */
export async function recordContentRevision(
  tx: ContentRevisionTx,
  input: RecordContentRevisionInput,
) {
  if (input.before === input.after) return null;
  const latest = await tx.contentRevision.findFirst({
    where: { targetKind: input.targetKind, targetId: input.targetId },
    orderBy: { revision: "desc" },
    select: { revision: true },
  });
  return tx.contentRevision.create({
    data: {
      id: input.id ?? randomUUID(),
      targetKind: input.targetKind,
      targetId: input.targetId,
      path: input.path ?? null,
      revision: (latest?.revision ?? 0) + 1,
      content: input.before,
      afterContent: input.after,
      spaceId: input.spaceId ?? null,
      organizationId: input.organizationId ?? null,
      userId: input.userId ?? null,
      memberUserId: input.memberUserId ?? null,
      authorUserId: input.authorUserId ?? null,
      authorBotId: input.authorBotId ?? null,
      authorBotName: input.authorBotName ?? null,
      reason: input.reason ?? null,
      undone: false,
      sourceRunId: input.sourceRunId ?? null,
      sourceThreadId: input.sourceThreadId ?? null,
      ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    },
  });
}

export function listContentRevisions(
  db: ContentRevisionDb,
  input: {
    targetKind: ContentRevisionTargetKind;
    targetId: string;
    take?: number;
    beforeRevision?: number;
  },
) {
  return db.contentRevision.findMany({
    where: {
      targetKind: input.targetKind,
      targetId: input.targetId,
      ...(input.beforeRevision !== undefined ? { revision: { lt: input.beforeRevision } } : {}),
    },
    orderBy: { revision: "desc" },
    ...(input.take !== undefined ? { take: input.take } : {}),
  });
}

export function latestContentRevision(
  db: ContentRevisionDb,
  input: {
    targetKind: ContentRevisionTargetKind;
    targetId: string;
    includeUndone?: boolean;
  },
) {
  return db.contentRevision.findFirst({
    where: {
      targetKind: input.targetKind,
      targetId: input.targetId,
      ...(input.includeUndone ? {} : { undone: false }),
    },
    orderBy: { revision: "desc" },
  });
}

export function markContentRevisionUndone(tx: ContentRevisionTx, id: string, undone: boolean) {
  return tx.contentRevision.update({
    where: { id },
    data: { undone },
  });
}

export function deleteContentRevisions(
  tx: Partial<ContentRevisionTx>,
  targetKind: ContentRevisionTargetKind,
  targetId: string,
) {
  if (!tx.contentRevision) return Promise.resolve({ count: 0 });
  return tx.contentRevision.deleteMany({
    where: { targetKind, targetId },
  });
}
