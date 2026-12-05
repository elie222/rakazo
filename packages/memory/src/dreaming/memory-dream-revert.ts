import { MEMORY_ARCHIVE_PATH, MEMORY_INDEX_PATH, MEMORY_LOG_PATH } from "@rakazo/contracts";
import { retry } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  isUniqueViolation,
  loadSpaceContentKeys,
  Prisma,
  readJsonColumn,
  withTransactionRetry,
} from "@rakazo/db";
import { normalizedEntryContent, normalizeMemoryLine } from "../entries/memory-entry-parse.js";
import type { TransactionClient } from "../entries/memory-entry-reconcile.js";
import { projectDocumentsInTx, toEntryRecord } from "../entries/memory-entry-reconcile.js";
import { findExpiredEntries } from "../entries/memory-entry-scoring.js";
import { MemoryEntryStore } from "../entries/memory-entry-store.js";
import { DreamSnapshotSchema } from "./memory-dream-schema.js";
import type { DreamScope } from "./types.js";

const MAX_SERIALIZABLE_ATTEMPTS = 3;

export function runWithDreamSerializableRetry<T>(
  prisma: PrismaClient,
  fn: (tx: TransactionClient) => Promise<T>,
): Promise<T> {
  return retry(
    () =>
      withTransactionRetry(() =>
        prisma.$transaction((tx) => fn(tx), {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        }),
      ),
    {
      attempts: MAX_SERIALIZABLE_ATTEMPTS,
      delayMs: 0,
      retryable: (error) => isUniqueViolation(error),
    },
  );
}

export interface RevertDreamRunInput {
  spaceId: string;
  userId: string;
  runId: string;
  force?: boolean;
  now?: Date;
}

export type RevertDreamRunResult =
  | {
      outcome: "reverted";
      runId: string;
      restoredEntryIds: string[];
      deletedEntryIds: string[];
      restoredScratchpadIds: string[];
      skippedConflicts: string[];
    }
  | {
      outcome: "not_found" | "already_reverted" | "not_revertible";
    };

/**
 * Atomically rolls back an `"applied"` `MemoryDreamRun` from its encrypted snapshot:
 * syncs pending manual Markdown edits first, restores `previousEntries` (clearing
 * `supersededById` BEFORE deleting `createdEntryIds` so `onDelete: Cascade` never wipes
 * restored entries), guards post-dream edits via `postUpdatedAt` unless `force: true`,
 * re-projects Markdown documents, and leaves `cursorToSeq` and `sharedSignalsConsumedAt`
 * untouched.
 */
export async function revertMemoryDreamRun(
  prisma: PrismaClient,
  input: RevertDreamRunInput,
): Promise<RevertDreamRunResult> {
  const now = input.now ?? new Date();
  const force = input.force ?? false;
  const entryStore = new MemoryEntryStore(prisma);
  await loadSpaceContentKeys(prisma, input.spaceId);

  return runWithDreamSerializableRetry(prisma, async (tx) => {
    const run = await tx.memoryDreamRun.findFirst({
      where: { id: input.runId, spaceId: input.spaceId },
    });
    if (!run) return { outcome: "not_found" as const };
    if (run.status === "reverted") return { outcome: "already_reverted" as const };
    if (run.status !== "applied" || !run.snapshot) {
      return { outcome: "not_revertible" as const };
    }

    let parsedSnapshotJson: unknown;
    try {
      parsedSnapshotJson = JSON.parse(run.snapshot);
    } catch {
      parsedSnapshotJson = null;
    }
    const snapshot = readJsonColumn(
      DreamSnapshotSchema,
      parsedSnapshotJson,
      { table: "memory_dream_runs", column: "snapshot", id: run.id },
      "reject",
    );

    const scope: DreamScope = run.scope === "user" ? "user" : "bot";
    const targetBotId = scope === "bot" ? run.botId : null;

    // Sync any unsynced manual Markdown edits before reading/checking `memory_entries`.
    await entryStore.ensureSynced(scope, targetBotId, { spaceId: input.spaceId }, tx);

    const committedAtMs = new Date(snapshot.committedAt).getTime();
    const isRowConflicted = (id: string, liveUpdatedAt: Date): boolean => {
      if (force) return false;
      const recorded = snapshot.postUpdatedAt?.[id];
      if (recorded) {
        return liveUpdatedAt.getTime() !== new Date(recorded).getTime();
      }
      return liveUpdatedAt.getTime() > committedAtMs;
    };

    const prevIds = snapshot.previousEntries.map((entry) => entry.id);
    const createdIds = snapshot.createdEntryIds;
    const scratchpadIds = snapshot.previousScratchpadItems.map((item) => item.id);

    const [livePrevRows, liveCreatedRows, liveScratchpadRows] = await Promise.all([
      prevIds.length > 0
        ? tx.memoryEntry.findMany({ where: { id: { in: prevIds }, spaceId: input.spaceId } })
        : Promise.resolve([]),
      createdIds.length > 0
        ? tx.memoryEntry.findMany({ where: { id: { in: createdIds }, spaceId: input.spaceId } })
        : Promise.resolve([]),
      scratchpadIds.length > 0
        ? tx.scratchpadItem.findMany({
            where: { id: { in: scratchpadIds }, spaceId: input.spaceId },
          })
        : Promise.resolve([]),
    ]);

    const livePrevMap = new Map(livePrevRows.map((row) => [row.id, row]));
    const liveCreatedMap = new Map(liveCreatedRows.map((row) => [row.id, row]));
    const liveScratchpadMap = new Map(liveScratchpadRows.map((row) => [row.id, row]));

    const skippedConflictSet = new Set<string>();
    const protectedCreatedIds = new Set<string>();
    const createdIdSet = new Set(createdIds);

    // Pre-pass 1: Protect created entries that were edited or later superseded post-dream.
    for (const createdId of createdIds) {
      const liveCreated = liveCreatedMap.get(createdId);
      if (
        liveCreated &&
        !force &&
        (isRowConflicted(createdId, liveCreated.updatedAt) || liveCreated.supersededById !== null)
      ) {
        protectedCreatedIds.add(createdId);
        skippedConflictSet.add(createdId);
      }
    }

    // Pre-pass 2: Protect created targets when ANY of their previousEntries (e.g. N-to-1) conflicted or was deleted.
    const resolveSupersededCreatedId = (shortId: string): string | null => {
      const op = snapshot.operations.find(
        (candidate) => candidate.op === "supersede" && candidate.targetShortIds.includes(shortId),
      );
      if (op?.op !== "supersede") return null;
      for (const siblingShortId of op.targetShortIds) {
        const siblingPrev = snapshot.previousEntries.find(
          (entry) => entry.shortId === siblingShortId,
        );
        const siblingSupersededBy = siblingPrev
          ? livePrevMap.get(siblingPrev.id)?.supersededById
          : null;
        if (siblingSupersededBy && createdIdSet.has(siblingSupersededBy)) {
          return siblingSupersededBy;
        }
      }
      const wantedContent = normalizedEntryContent(normalizeMemoryLine(op.content));
      const matchedCreated = snapshot.createdEntries.find(
        (entry) =>
          createdIdSet.has(entry.id) && normalizedEntryContent(entry.content) === wantedContent,
      );
      return matchedCreated?.id ?? null;
    };

    for (const prev of snapshot.previousEntries) {
      const live = livePrevMap.get(prev.id);
      if (!live) {
        skippedConflictSet.add(prev.id);
        if (!force) {
          const replacementId = resolveSupersededCreatedId(prev.shortId);
          if (replacementId) {
            protectedCreatedIds.add(replacementId);
            skippedConflictSet.add(replacementId);
          }
        }
        continue;
      }
      if (isRowConflicted(prev.id, live.updatedAt)) {
        skippedConflictSet.add(prev.id);
        if (live.supersededById && createdIdSet.has(live.supersededById)) {
          protectedCreatedIds.add(live.supersededById);
          skippedConflictSet.add(live.supersededById);
        }
      }
    }

    const restoredEntryIds: string[] = [];
    const dirtyPaths = new Set<string>([MEMORY_INDEX_PATH, MEMORY_ARCHIVE_PATH]);
    if (scope === "bot") dirtyPaths.add(MEMORY_LOG_PATH);

    // Step 1: Restore non-conflicted `previousEntries` (clearing `supersededById`) BEFORE deleting any `createdEntryIds`.
    for (const prev of snapshot.previousEntries) {
      const live = livePrevMap.get(prev.id);
      if (!live || skippedConflictSet.has(prev.id)) {
        continue;
      }
      if (live.supersededById && protectedCreatedIds.has(live.supersededById)) {
        skippedConflictSet.add(prev.id);
        continue;
      }

      // Encrypted columns (`content`, `topic`, `endsWhen`) must be updated by `{ where: { id } }`.
      await tx.memoryEntry.update({
        where: { id: prev.id },
        data: {
          documentPath: prev.documentPath,
          kind: prev.kind,
          tier: prev.tier,
          topic: prev.topic,
          content: prev.content,
          savedDate: prev.savedDate,
          expiresAt: prev.expiresAt,
          endsWhen: prev.endsWhen,
          importance: prev.importance,
          supersededById: prev.supersededById,
        },
      });
      restoredEntryIds.push(prev.id);
      dirtyPaths.add(prev.documentPath);
      dirtyPaths.add(live.documentPath);
    }

    // Step 2: Safely delete only non-protected `createdEntryIds`.
    const candidateDeleteIds = createdIds.filter((id) => !protectedCreatedIds.has(id));
    let toDeleteIds = candidateDeleteIds;
    if (candidateDeleteIds.length > 0) {
      const remainingRefs = await tx.memoryEntry.findMany({
        where: { supersededById: { in: candidateDeleteIds }, spaceId: input.spaceId },
        select: { id: true, supersededById: true },
      });
      if (remainingRefs.length > 0) {
        if (!force) {
          const blockedCreated = new Set(
            remainingRefs
              .map((ref) => ref.supersededById)
              .filter((id): id is string => Boolean(id)),
          );
          for (const id of blockedCreated) skippedConflictSet.add(id);
          toDeleteIds = candidateDeleteIds.filter((id) => !blockedCreated.has(id));
        } else {
          await tx.memoryEntry.updateMany({
            where: { id: { in: remainingRefs.map((ref) => ref.id) }, spaceId: input.spaceId },
            data: { supersededById: null },
          });
        }
      }
    }

    const deletedEntryIds: string[] = [];
    if (toDeleteIds.length > 0) {
      for (const createdId of toDeleteIds) {
        const liveCreated = liveCreatedMap.get(createdId);
        if (liveCreated) {
          dirtyPaths.add(liveCreated.documentPath);
          deletedEntryIds.push(createdId);
        }
      }
      await tx.memoryEntry.deleteMany({
        where: { id: { in: toDeleteIds }, spaceId: input.spaceId },
      });
    }

    // Step 3: Restore scratchpad items unless edited post-dream.
    const restoredScratchpadIds: string[] = [];
    for (const sp of snapshot.previousScratchpadItems) {
      const live = liveScratchpadMap.get(sp.id);
      if (!live) {
        skippedConflictSet.add(sp.id);
        continue;
      }
      if (isRowConflicted(sp.id, live.updatedAt)) {
        skippedConflictSet.add(sp.id);
        continue;
      }
      await tx.scratchpadItem.update({
        where: { id: sp.id },
        data: { status: sp.status, notes: sp.notes },
      });
      restoredScratchpadIds.push(sp.id);
    }

    // Step 4: Re-project MEMORY.md / LOG.md / ARCHIVE.md.
    const [existingDocs, remainingRows] = await Promise.all([
      tx.memoryDocument.findMany({
        where: { spaceId: input.spaceId, scope, botId: targetBotId },
        orderBy: [{ updatedAt: "desc" }, { path: "asc" }],
      }),
      tx.memoryEntry.findMany({
        where: {
          spaceId: input.spaceId,
          scope,
          botId: targetBotId,
          supersededById: null,
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
    ]);

    const remainingEntries = remainingRows.map(toEntryRecord);
    if (existingDocs.length > 0 || remainingEntries.length > 0) {
      await projectDocumentsInTx(tx, {
        spaceId: input.spaceId,
        userId: input.userId,
        scope,
        botId: targetBotId,
        paths: dirtyPaths,
        entries: remainingEntries,
        existingDocs,
        writeTime: now,
      });
    }

    // Step 5: Mark run reverted while keeping `cursorToSeq` and `sharedSignalsConsumedAt` intact.
    await tx.memoryDreamRun.update({
      where: { id: run.id },
      data: { status: "reverted", revertedAt: now },
    });

    return {
      outcome: "reverted" as const,
      runId: run.id,
      restoredEntryIds,
      deletedEntryIds,
      restoredScratchpadIds,
      skippedConflicts: [...skippedConflictSet],
    };
  });
}

export interface ExpiryOnlyMaintenanceInput {
  spaceId: string;
  userId: string;
  scope: DreamScope;
  botId: string | null;
  endedBefore: string;
  now?: Date;
}

/** Zero-token deterministic expiry archival when the dream gate returns `"expiry_only"`. */
export async function runExpiryOnlyMaintenance(
  prisma: PrismaClient,
  input: ExpiryOnlyMaintenanceInput,
): Promise<{ archivedCount: number }> {
  const now = input.now ?? new Date();
  const targetBotId = input.scope === "bot" ? input.botId : null;
  const entryStore = new MemoryEntryStore(prisma);
  await loadSpaceContentKeys(prisma, input.spaceId);

  return runWithDreamSerializableRetry(prisma, async (tx) => {
    await entryStore.ensureSynced(input.scope, targetBotId, { spaceId: input.spaceId }, tx);

    const rows = await tx.memoryEntry.findMany({
      where: {
        spaceId: input.spaceId,
        scope: input.scope,
        botId: targetBotId,
        supersededById: null,
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const entries = rows.map(toEntryRecord);
    const expired = findExpiredEntries(entries, input.endedBefore);
    if (expired.length === 0) return { archivedCount: 0 };

    const expiredIds = expired.map((entry) => entry.id);
    await tx.memoryEntry.updateMany({
      where: { id: { in: expiredIds }, spaceId: input.spaceId },
      data: { tier: "archived" },
    });

    const expiredSet = new Set(expiredIds);
    const dirtyPaths = new Set<string>([MEMORY_ARCHIVE_PATH]);
    for (const entry of entries) {
      if (expiredSet.has(entry.id)) {
        entry.tier = "archived";
        dirtyPaths.add(entry.documentPath);
      }
    }

    const existingDocs = await tx.memoryDocument.findMany({
      where: { spaceId: input.spaceId, scope: input.scope, botId: targetBotId },
      orderBy: [{ updatedAt: "desc" }, { path: "asc" }],
    });

    await projectDocumentsInTx(tx, {
      spaceId: input.spaceId,
      userId: input.userId,
      scope: input.scope,
      botId: targetBotId,
      paths: dirtyPaths,
      entries,
      existingDocs,
      writeTime: now,
    });

    return { archivedCount: expired.length };
  });
}
