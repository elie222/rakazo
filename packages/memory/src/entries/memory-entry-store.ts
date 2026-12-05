import { MEMORY_ARCHIVE_PATH, MEMORY_INDEX_PATH, MEMORY_LOG_PATH } from "@rakazo/contracts";
import { byteLength, retry } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { isUniqueViolation, loadSpaceContentKeys, Prisma, withTransactionRetry } from "@rakazo/db";
import { applyEntriesInTx } from "./memory-entry-apply.js";
import { extractLeadingHeading, renderMemoryDocument } from "./memory-entry-parse.js";
import type {
  DbClient,
  RawDocumentRow,
  SyncDocumentInput,
  TransactionClient,
} from "./memory-entry-reconcile.js";
import {
  deleteEntriesWithAncestors,
  projectDocumentsInTx,
  syncDocumentInClient,
  toEntryRecord,
} from "./memory-entry-reconcile.js";
import {
  BOT_L2_MAX_BYTES,
  BOT_L2_MAX_COUNT,
  comparePromptOrder,
  findExpiredEntries,
  partitionBotLogEntries,
} from "./memory-entry-scoring.js";
import { buildColdTopicDirectory, createMemorySearchAccumulator } from "./memory-entry-search.js";
import type {
  ApplyEntriesOptions,
  ApplyEntriesResult,
  MemoryEntryRecord,
  MemoryEntryScope,
  MemorySearchOptions,
  MemorySearchResponse,
  PromptMemoryDocSection,
  PromptMemorySnapshot,
} from "./types.js";

const MAX_SHORT_ID_ATTEMPTS = 3;
export const MEMORY_SEARCH_BATCH_SIZE = 500;

/**
 * Structured MemoryEntry persistence, bidirectional Markdown projection, lazy document sync,
 * scoring/expiry maintenance, and permission-scoped bilingual search.
 */
export class MemoryEntryStore {
  constructor(private readonly prisma: PrismaClient) {}

  private runWithSerializableRetry<T>(fn: (tx: TransactionClient) => Promise<T>): Promise<T> {
    return retry(
      () =>
        withTransactionRetry(() =>
          this.prisma.$transaction((tx) => fn(tx), {
            isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          }),
        ),
      {
        attempts: MAX_SHORT_ID_ATTEMPTS,
        delayMs: 0,
        retryable: (error) => isUniqueViolation(error),
      },
    );
  }

  private async loadScopeDocs(
    db: DbClient,
    spaceId: string,
    scope: MemoryEntryScope,
    botId: string | null,
  ): Promise<RawDocumentRow[]> {
    return db.memoryDocument.findMany({
      where: {
        spaceId,
        scope,
        botId: scope === "bot" ? botId : null,
      },
      orderBy: [{ updatedAt: "desc" }, { path: "asc" }],
    });
  }

  /**
   * 3-step set reconciliation from a Markdown MemoryDocument to MemoryEntry rows:
   * preserves id/hitCount/lastUsedAt/importance/createdAt/authorBotId for matching keys,
   * inserts added lines via createMany, hard-deletes removed lines, and updates entriesSyncedAt.
   */
  async syncDocumentToEntries(
    doc: SyncDocumentInput,
    options: { tx?: TransactionClient; defaultAuthorBotId?: string | null } = {},
  ): Promise<void> {
    if (options.tx) {
      await syncDocumentInClient(options.tx, doc, options.defaultAuthorBotId ?? null);
      return;
    }
    await loadSpaceContentKeys(this.prisma, doc.spaceId);
    await this.runWithSerializableRetry((tx) =>
      syncDocumentInClient(tx, doc, options.defaultAuthorBotId ?? null),
    );
  }

  /** Lazily backfills/reconciles stale documents and purges orphaned entries left by prior document deletes. */
  async ensureSynced(
    scope: MemoryEntryScope,
    botId: string | null,
    context: { spaceId: string },
    tx?: TransactionClient,
  ): Promise<void> {
    const resolvedBotId = scope === "bot" ? botId : null;
    const inspectScope = async (db: DbClient) => {
      const docs = await db.memoryDocument.findMany({
        where: {
          spaceId: context.spaceId,
          scope,
          botId: resolvedBotId,
        },
        orderBy: [{ path: "asc" }],
      });
      const dirty = docs
        .filter((doc) => doc.entriesSyncedAt === null || doc.entriesSyncedAt < doc.updatedAt)
        .sort((left, right) => {
          if (left.path === MEMORY_ARCHIVE_PATH && right.path !== MEMORY_ARCHIVE_PATH) return 1;
          if (right.path === MEMORY_ARCHIVE_PATH && left.path !== MEMORY_ARCHIVE_PATH) return -1;
          return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
        });
      const validPaths = new Set<string>([
        MEMORY_INDEX_PATH,
        MEMORY_LOG_PATH,
        MEMORY_ARCHIVE_PATH,
        ...docs.map((doc) => doc.path),
      ]);
      const entryRefs = await db.memoryEntry.findMany({
        where: {
          spaceId: context.spaceId,
          scope,
          botId: resolvedBotId,
        },
        select: { id: true, documentPath: true, tier: true, userId: true },
      });
      const orphans = entryRefs.filter((row) => !validPaths.has(row.documentPath));
      return { docs, dirty, orphans };
    };

    const applySyncInTx = async (innerTx: TransactionClient) => {
      const { docs, dirty, orphans } = await inspectScope(innerTx);
      if (orphans.length > 0) {
        await deleteEntriesWithAncestors(
          innerTx,
          orphans.map((row) => row.id),
        );
        const archiveDirty = dirty.some((doc) => doc.path === MEMORY_ARCHIVE_PATH);
        if (
          !archiveDirty &&
          (orphans.some((row) => row.tier === "cold" || row.tier === "archived") ||
            docs.some((doc) => doc.path === MEMORY_ARCHIVE_PATH))
        ) {
          const remainingRows = await innerTx.memoryEntry.findMany({
            where: {
              spaceId: context.spaceId,
              scope,
              botId: resolvedBotId,
              supersededById: null,
            },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          });
          const remainingEntries = remainingRows.map(toEntryRecord);
          const ownerUserId = orphans[0]?.userId ?? docs[0]?.userId ?? remainingEntries[0]?.userId;
          if (ownerUserId) {
            await projectDocumentsInTx(innerTx, {
              spaceId: context.spaceId,
              userId: ownerUserId,
              scope,
              botId: resolvedBotId,
              paths: new Set([MEMORY_ARCHIVE_PATH]),
              entries: remainingEntries,
              existingDocs: docs,
              writeTime: new Date(),
            });
          }
        }
      }
      for (const doc of dirty) {
        await syncDocumentInClient(innerTx, doc, null);
      }
    };

    if (tx) {
      await applySyncInTx(tx);
      return;
    }

    const initial = await inspectScope(this.prisma);
    if (initial.dirty.length === 0 && initial.orphans.length === 0) return;

    await loadSpaceContentKeys(this.prisma, context.spaceId);
    await this.runWithSerializableRetry(applySyncInTx);
  }

  /**
   * Loads prompt-ready hot memory state for a bot and its Space's shared memory:
   * lazily syncs stale documents, applies explicit date expiry + Bot L2 decay,
   * returns stably ordered (`createdAt ASC, id ASC`) sections, `seenEntryIds`, and `coldTopics`.
   */
  async loadPromptState(options: {
    spaceId: string;
    botId: string;
    today: string;
    endedBefore?: string;
    now?: Date;
    maxL2Bytes?: number;
    maxL2Count?: number;
  }): Promise<PromptMemorySnapshot> {
    const now = options.now ?? new Date();
    const endedBefore = options.endedBefore ?? options.today;

    await this.ensureSynced("bot", options.botId, { spaceId: options.spaceId });
    await this.ensureSynced("user", null, { spaceId: options.spaceId });

    const loadAllEntries = async (db: DbClient) => {
      const rows = await db.memoryEntry.findMany({
        where: {
          spaceId: options.spaceId,
          supersededById: null,
          OR: [
            { scope: "user", botId: null },
            { scope: "bot", botId: options.botId },
          ],
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      return rows.map(toEntryRecord);
    };

    const planMaintenance = (source: readonly MemoryEntryRecord[]) => {
      const expired = findExpiredEntries(source, endedBefore);
      const expiredIds = new Set(expired.map((entry) => entry.id));
      const afterExpiry = source.map((entry) =>
        expiredIds.has(entry.id) ? { ...entry, tier: "archived" as const } : entry,
      );
      const logPartition = partitionBotLogEntries(afterExpiry, {
        now,
        maxBytes: options.maxL2Bytes ?? BOT_L2_MAX_BYTES,
        maxCount: options.maxL2Count ?? BOT_L2_MAX_COUNT,
      });
      const demotedLogIds = new Set(logPartition.demoted.map((entry) => entry.id));
      const promotedLogIds = new Set(logPartition.promoted.map((entry) => entry.id));
      const hasChanges = expiredIds.size > 0 || demotedLogIds.size > 0 || promotedLogIds.size > 0;
      return {
        expired,
        expiredIds,
        logPartition,
        demotedLogIds,
        promotedLogIds,
        hasChanges,
      };
    };

    let entries = await loadAllEntries(this.prisma);
    const initialPlan = planMaintenance(entries);

    if (initialPlan.hasChanges) {
      await loadSpaceContentKeys(this.prisma, options.spaceId);
      await this.runWithSerializableRetry(async (tx) => {
        // Reconcile any human edit committed between the initial sync and this transaction
        // so maintenance projection never overwrites fresher Markdown content.
        await this.ensureSynced("bot", options.botId, { spaceId: options.spaceId }, tx);
        await this.ensureSynced("user", null, { spaceId: options.spaceId }, tx);

        const syncedEntries = await loadAllEntries(tx);
        const txPlan = planMaintenance(syncedEntries);
        if (!txPlan.hasChanges) {
          entries = syncedEntries;
          return;
        }

        if (txPlan.expiredIds.size > 0) {
          await tx.memoryEntry.updateMany({
            where: { id: { in: [...txPlan.expiredIds] } },
            data: { tier: "archived" },
          });
        }
        if (txPlan.demotedLogIds.size > 0) {
          await tx.memoryEntry.updateMany({
            where: { id: { in: [...txPlan.demotedLogIds] } },
            data: { tier: "cold" },
          });
        }
        if (txPlan.promotedLogIds.size > 0) {
          await tx.memoryEntry.updateMany({
            where: { id: { in: [...txPlan.promotedLogIds] } },
            data: { tier: "hot" },
          });
        }

        const freshEntries = await loadAllEntries(tx);
        const botEntries = freshEntries.filter((entry) => entry.scope === "bot");
        const sharedEntries = freshEntries.filter((entry) => entry.scope === "user");

        const botDirtyPaths = new Set<string>();
        for (const entry of [
          ...txPlan.expired,
          ...txPlan.logPartition.demoted,
          ...txPlan.logPartition.promoted,
        ]) {
          if (entry.scope === "bot") {
            botDirtyPaths.add(entry.documentPath);
            botDirtyPaths.add(MEMORY_ARCHIVE_PATH);
          }
        }
        if (txPlan.demotedLogIds.size > 0 || txPlan.promotedLogIds.size > 0) {
          botDirtyPaths.add(MEMORY_LOG_PATH);
          botDirtyPaths.add(MEMORY_ARCHIVE_PATH);
        }

        const sharedDirtyPaths = new Set<string>();
        for (const entry of txPlan.expired) {
          if (entry.scope === "user") {
            sharedDirtyPaths.add(entry.documentPath);
            sharedDirtyPaths.add(MEMORY_ARCHIVE_PATH);
          }
        }

        if (botDirtyPaths.size > 0) {
          const botDocs = await this.loadScopeDocs(tx, options.spaceId, "bot", options.botId);
          const ownerUserId = botDocs[0]?.userId ?? botEntries[0]?.userId;
          if (ownerUserId) {
            await projectDocumentsInTx(tx, {
              spaceId: options.spaceId,
              userId: ownerUserId,
              scope: "bot",
              botId: options.botId,
              paths: botDirtyPaths,
              entries: botEntries,
              existingDocs: botDocs,
              writeTime: now,
            });
          }
        }
        if (sharedDirtyPaths.size > 0) {
          const sharedDocs = await this.loadScopeDocs(tx, options.spaceId, "user", null);
          const ownerUserId = sharedDocs[0]?.userId ?? sharedEntries[0]?.userId;
          if (ownerUserId) {
            await projectDocumentsInTx(tx, {
              spaceId: options.spaceId,
              userId: ownerUserId,
              scope: "user",
              botId: null,
              paths: sharedDirtyPaths,
              entries: sharedEntries,
              existingDocs: sharedDocs,
              writeTime: now,
            });
          }
        }
        entries = freshEntries;
      });
    }

    const [botDocs, sharedDocs] = await Promise.all([
      this.loadScopeDocs(this.prisma, options.spaceId, "bot", options.botId),
      this.loadScopeDocs(this.prisma, options.spaceId, "user", null),
    ]);

    const botDocMap = new Map(botDocs.map((doc) => [doc.path, doc]));
    const sharedDocMap = new Map(sharedDocs.map((doc) => [doc.path, doc]));

    const hotBot = entries
      .filter((entry) => entry.scope === "bot" && entry.tier === "hot")
      .sort(comparePromptOrder);
    const hotShared = entries
      .filter((entry) => entry.scope === "user" && entry.tier === "hot")
      .sort(comparePromptOrder);

    const botL1 = hotBot.filter(
      (entry) => entry.kind === "profile" && entry.documentPath === MEMORY_INDEX_PATH,
    );
    const botL2 = hotBot.filter((entry) => entry.kind === "log");
    const sharedL1 = hotShared.filter(
      (entry) => entry.kind === "profile" && entry.documentPath === MEMORY_INDEX_PATH,
    );

    const otherBotDocs = buildOtherDocSections(hotBot, botDocs, "bot", now);
    const otherSharedDocs = buildOtherDocSections(hotShared, sharedDocs, "user", now);

    const botL1Doc = botDocMap.get(MEMORY_INDEX_PATH);
    const botL2Doc = botDocMap.get(MEMORY_LOG_PATH);
    const sharedL1Doc = sharedDocMap.get(MEMORY_INDEX_PATH);

    const seenEntryIds = [
      ...botL1,
      ...botL2,
      ...otherBotDocs.flatMap((doc) => doc.entries),
      ...sharedL1,
      ...otherSharedDocs.flatMap((doc) => doc.entries),
    ].map((entry) => entry.id);

    const { coldTopics, totalColdCount } = buildColdTopicDirectory(entries);

    return {
      botL1,
      botL1Bytes: byteLength(
        renderMemoryDocument(botL1, {
          path: MEMORY_INDEX_PATH,
          heading: botL1Doc ? extractLeadingHeading(botL1Doc.content) : null,
        }),
      ),
      botL1Revision: botL1Doc?.revision ?? 0,
      botL2,
      botL2Bytes: byteLength(renderMemoryDocument(botL2, { path: MEMORY_LOG_PATH })),
      botL2Revision: botL2Doc?.revision ?? 0,
      otherBotDocs,
      sharedL1,
      sharedL1Bytes: byteLength(
        renderMemoryDocument(sharedL1, {
          path: MEMORY_INDEX_PATH,
          heading: sharedL1Doc ? extractLeadingHeading(sharedL1Doc.content) : null,
        }),
      ),
      sharedL1Revision: sharedL1Doc?.revision ?? 0,
      otherSharedDocs,
      seenEntryIds,
      coldTopics,
      totalColdCount,
    };
  }

  /**
   * Atomically applies `add` / `replace` / `remove` operations with monotonic `shortId` allocation,
   * `seenEntryIds` lock enforcement, Shared cross-bot isolation, scoring/overflow demotion,
   * and clean Markdown projection back to `MemoryDocument`.
   */
  async applyOperations(options: ApplyEntriesOptions): Promise<ApplyEntriesResult> {
    if (options.operations.length === 0) {
      return {
        ok: true,
        created: [],
        replaced: [],
        removed: [],
        demoted: [],
        archived: [],
        addedSeenEntryIds: [],
      };
    }

    const targetBotId = options.scope === "bot" ? options.botId : null;
    await loadSpaceContentKeys(this.prisma, options.spaceId);

    return this.runWithSerializableRetry(async (tx) => {
      await this.ensureSynced(options.scope, targetBotId, { spaceId: options.spaceId }, tx);
      const existingDocs = await this.loadScopeDocs(
        tx,
        options.spaceId,
        options.scope,
        targetBotId,
      );
      return applyEntriesInTx(tx, options, existingDocs);
    });
  }

  private async scanEntryBatches(
    where: Prisma.MemoryEntryWhereInput,
    onBatch: (records: MemoryEntryRecord[]) => void,
  ): Promise<void> {
    let lastId: string | undefined;
    while (true) {
      const rows = await this.prisma.memoryEntry.findMany({
        where: lastId ? { ...where, id: { gt: lastId } } : where,
        orderBy: [{ id: "asc" }],
        take: MEMORY_SEARCH_BATCH_SIZE,
      });
      if (rows.length === 0) break;
      onBatch(rows.map(toEntryRecord));
      if (rows.length < MEMORY_SEARCH_BATCH_SIZE) break;
      lastId = rows[rows.length - 1]!.id;
    }
  }

  /** Searches decrypted memory entries within the bot's Space & permission boundary. */
  async searchEntries(options: MemorySearchOptions): Promise<MemorySearchResponse> {
    const scope = options.scope ?? "all";
    if (scope !== "user" && scope !== "shared") {
      await this.ensureSynced("bot", options.botId, { spaceId: options.spaceId });
    }
    if (scope !== "bot") {
      await this.ensureSynced("user", null, { spaceId: options.spaceId });
    }

    const whereScope =
      scope === "bot"
        ? { scope: "bot" as const, botId: options.botId }
        : scope === "user" || scope === "shared"
          ? { scope: "user" as const, botId: null }
          : {
              OR: [
                { scope: "user" as const, botId: null },
                { scope: "bot" as const, botId: options.botId },
              ],
            };

    const baseWhere: Prisma.MemoryEntryWhereInput = {
      spaceId: options.spaceId,
      ...whereScope,
      ...(options.includeSuperseded ? {} : { supersededById: null }),
    };

    await loadSpaceContentKeys(this.prisma, options.spaceId);
    const acc = createMemorySearchAccumulator(options);
    await this.scanEntryBatches(baseWhere, (batch) => acc.addBatch(batch));

    const overflowKeys = acc.needsOverflowTopicPass();
    if (overflowKeys) {
      acc.startOverflowPass(overflowKeys);
      await this.scanEntryBatches(baseWhere, (batch) => acc.addOverflowBatch(batch));
    }

    return acc.finish();
  }

  /** Increments `hitCount` and updates `lastUsedAt` on non-encrypted scalar columns only. */
  async recordHits(ids: readonly string[], now = new Date()): Promise<void> {
    const uniqueIds = [...new Set(ids)].filter(Boolean);
    if (uniqueIds.length === 0) return;
    await this.prisma.memoryEntry.updateMany({
      where: { id: { in: uniqueIds } },
      data: {
        hitCount: { increment: 1 },
        lastUsedAt: now,
      },
    });
  }

  private async removeDocumentEntriesInTx(
    tx: TransactionClient,
    options: {
      spaceId: string;
      scope: MemoryEntryScope;
      botId: string | null;
      documentPath: string;
    },
  ): Promise<{ count: number }> {
    const botId = options.scope === "bot" ? options.botId : null;
    const where =
      options.documentPath === MEMORY_ARCHIVE_PATH
        ? {
            spaceId: options.spaceId,
            scope: options.scope,
            botId,
            tier: { in: ["cold", "archived"] },
          }
        : options.documentPath === MEMORY_LOG_PATH && options.scope === "bot"
          ? {
              spaceId: options.spaceId,
              scope: "bot" as const,
              botId,
              tier: "hot",
              OR: [{ documentPath: MEMORY_LOG_PATH }, { kind: "log" }],
            }
          : {
              spaceId: options.spaceId,
              scope: options.scope,
              botId,
              documentPath: options.documentPath,
            };

    const targets = await tx.memoryEntry.findMany({
      where,
      select: { id: true, tier: true, userId: true },
    });
    if (targets.length === 0) return { count: 0 };

    await deleteEntriesWithAncestors(
      tx,
      targets.map((row) => row.id),
    );

    if (options.documentPath !== MEMORY_ARCHIVE_PATH) {
      const existingDocs = await this.loadScopeDocs(tx, options.spaceId, options.scope, botId);
      const hadColdOrArchived = targets.some(
        (row) => row.tier === "cold" || row.tier === "archived",
      );
      const hasArchiveDoc = existingDocs.some((doc) => doc.path === MEMORY_ARCHIVE_PATH);
      if (hadColdOrArchived || hasArchiveDoc) {
        const remainingRows = await tx.memoryEntry.findMany({
          where: {
            spaceId: options.spaceId,
            scope: options.scope,
            botId,
            supersededById: null,
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
        const remainingEntries = remainingRows.map(toEntryRecord);
        const ownerUserId =
          targets[0]?.userId ?? existingDocs[0]?.userId ?? remainingEntries[0]?.userId;
        if (ownerUserId) {
          await projectDocumentsInTx(tx, {
            spaceId: options.spaceId,
            userId: ownerUserId,
            scope: options.scope,
            botId,
            paths: new Set([MEMORY_ARCHIVE_PATH]),
            entries: remainingEntries,
            existingDocs,
            writeTime: new Date(),
          });
        }
      }
    }

    return { count: targets.length };
  }

  /** Removes MemoryEntry rows belonging to a deleted MemoryDocument (`memory/remove` cleanup). */
  async removeDocumentEntries(options: {
    spaceId: string;
    scope: MemoryEntryScope;
    botId?: string | null;
    documentPath: string;
    tx?: TransactionClient;
  }): Promise<{ count: number }> {
    const botId = options.scope === "bot" ? (options.botId ?? null) : null;
    if (options.tx) {
      return this.removeDocumentEntriesInTx(options.tx, {
        spaceId: options.spaceId,
        scope: options.scope,
        botId,
        documentPath: options.documentPath,
      });
    }
    await loadSpaceContentKeys(this.prisma, options.spaceId);
    return this.runWithSerializableRetry((tx) =>
      this.removeDocumentEntriesInTx(tx, {
        spaceId: options.spaceId,
        scope: options.scope,
        botId,
        documentPath: options.documentPath,
      }),
    );
  }

  /** Atomically deletes a MemoryDocument and its MemoryEntry rows in one serializable transaction. */
  async removeDocumentWithEntries(options: {
    id?: string;
    spaceId: string;
    scope: MemoryEntryScope;
    botId?: string | null;
    documentPath: string;
  }): Promise<{ removed: boolean; count: number }> {
    const botId = options.scope === "bot" ? (options.botId ?? null) : null;
    await loadSpaceContentKeys(this.prisma, options.spaceId);

    return this.runWithSerializableRetry(async (tx) => {
      const { count: removedDocs } = await tx.memoryDocument.deleteMany({
        where: {
          ...(options.id ? { id: options.id } : {}),
          spaceId: options.spaceId,
          scope: options.scope,
          botId,
          path: options.documentPath,
        },
      });
      if (removedDocs === 0) return { removed: false, count: 0 };
      const { count } = await this.removeDocumentEntriesInTx(tx, {
        spaceId: options.spaceId,
        scope: options.scope,
        botId,
        documentPath: options.documentPath,
      });
      return { removed: true, count };
    });
  }
}

function buildOtherDocSections(
  hotList: readonly MemoryEntryRecord[],
  docs: readonly RawDocumentRow[],
  scope: MemoryEntryScope,
  now: Date,
): PromptMemoryDocSection[] {
  const grouped = new Map<string, MemoryEntryRecord[]>();
  for (const entry of hotList) {
    if (
      entry.documentPath === MEMORY_INDEX_PATH ||
      entry.documentPath === MEMORY_LOG_PATH ||
      entry.documentPath === MEMORY_ARCHIVE_PATH
    ) {
      continue;
    }
    const bucket = grouped.get(entry.documentPath);
    if (bucket) bucket.push(entry);
    else grouped.set(entry.documentPath, [entry]);
  }

  const sections: PromptMemoryDocSection[] = [];
  for (const doc of docs) {
    const list = grouped.get(doc.path);
    if (!list || list.length === 0) continue;
    sections.push({
      path: doc.path,
      scope,
      entries: list,
      bytes: byteLength(
        renderMemoryDocument(list, {
          path: doc.path,
          heading: extractLeadingHeading(doc.content),
        }),
      ),
      revision: doc.revision,
      updatedAt: doc.updatedAt.toISOString(),
    });
    grouped.delete(doc.path);
  }
  for (const [path, list] of grouped.entries()) {
    sections.push({
      path,
      scope,
      entries: list,
      bytes: byteLength(renderMemoryDocument(list, { path })),
      revision: 1,
      updatedAt: now.toISOString(),
    });
  }
  return sections;
}
