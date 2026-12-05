import { MEMORY_ARCHIVE_PATH, MEMORY_INDEX_PATH, MEMORY_LOG_PATH } from "@rakazo/contracts";
import { byteLength } from "@rakazo/core";
import { botMemoryMaxBytes } from "@rakazo/core/node/bot-memory-limit";
import type { PrismaClient } from "@rakazo/db";
import { loadSpaceContentKeys } from "@rakazo/db";
import {
  extractLeadingHeading,
  MAX_BOT_MEMORY_TOPIC_LENGTH,
  normalizedEntryKey,
  normalizeMemoryLine,
  normalizeMemoryTopic,
  parseUntil,
  renderMemoryDocument,
} from "../entries/memory-entry-parse.js";
import type { RawDocumentRow, TransactionClient } from "../entries/memory-entry-reconcile.js";
import {
  createShortIdAllocator,
  projectDocumentsInTx,
  toEntryRecord,
} from "../entries/memory-entry-reconcile.js";
import {
  BOT_L2_MAX_BYTES,
  BOT_L2_MAX_COUNT,
  findExpiredEntries,
  importanceToNumber,
  partitionBotLogEntries,
  selectL1OverflowDemotions,
} from "../entries/memory-entry-scoring.js";
import type { MemoryEntryKind, MemoryEntryRecord, MemoryEntryTier } from "../entries/types.js";
import { DREAM_SNAPSHOT_RETENTION_DAYS } from "./memory-dream-constants.js";
import { runWithDreamSerializableRetry } from "./memory-dream-revert.js";
import { resolveDreamSupersedeExpiry } from "./memory-dream-validate.js";
import type {
  DreamPlan,
  DreamRevisions,
  DreamRunStats,
  DreamScope,
  DreamSnapshot,
  DreamSnapshotEntry,
  DreamSnapshotScratchpadItem,
  DreamTriggerReason,
} from "./types.js";

export type {
  ExpiryOnlyMaintenanceInput,
  RevertDreamRunInput,
  RevertDreamRunResult,
} from "./memory-dream-revert.js";
export { revertMemoryDreamRun, runExpiryOnlyMaintenance } from "./memory-dream-revert.js";

const DAY_MS = 86_400_000;
const SNAPSHOT_PRUNE_BATCH_SIZE = 50;

class DreamCommitRejectedError extends Error {
  constructor(readonly rejectReason: string) {
    super(rejectReason);
    this.name = "DreamCommitRejectedError";
  }
}

export function dreamRevisionKey(scope: DreamScope, path: string): string {
  return `${scope}:${path}`;
}

function buildRevisionMap(scope: DreamScope, docs: readonly RawDocumentRow[]): DreamRevisions {
  const revisions: DreamRevisions = {};
  for (const doc of docs) {
    revisions[dreamRevisionKey(scope, doc.path)] = doc.revision;
  }
  return revisions;
}

function serializeSnapshotEntry(entry: MemoryEntryRecord): DreamSnapshotEntry {
  return {
    id: entry.id,
    spaceId: entry.spaceId,
    userId: entry.userId,
    botId: entry.botId,
    scope: entry.scope,
    documentPath: entry.documentPath,
    authorBotId: entry.authorBotId,
    kind: entry.kind,
    tier: entry.tier,
    shortId: entry.shortId,
    topic: entry.topic,
    content: entry.content,
    savedDate: entry.savedDate,
    expiresAt: entry.expiresAt,
    endsWhen: entry.endsWhen,
    importance: entry.importance,
    hitCount: entry.hitCount,
    lastUsedAt: entry.lastUsedAt ? entry.lastUsedAt.toISOString() : null,
    supersededById: entry.supersededById,
    sourceRunId: entry.sourceRunId,
    sourceThreadId: entry.sourceThreadId,
    createdAt: entry.createdAt.toISOString(),
    updatedAt: entry.updatedAt.toISOString(),
  };
}

async function pruneExpiredSnapshotsInTx(
  tx: TransactionClient,
  params: { spaceId: string; scope: DreamScope; botId: string | null; now: Date },
): Promise<void> {
  const cutoff = new Date(params.now.getTime() - DREAM_SNAPSHOT_RETENTION_DAYS * DAY_MS);
  const stale = await tx.memoryDreamRun.findMany({
    where: {
      spaceId: params.spaceId,
      scope: params.scope,
      botId: params.botId,
      createdAt: { lt: cutoff },
      snapshot: { not: null },
    },
    select: { id: true },
    orderBy: [{ createdAt: "asc" }],
    take: SNAPSHOT_PRUNE_BATCH_SIZE,
  });
  for (const row of stale) {
    // Encrypted columns must always be updated individually by `{ where: { id } }`.
    await tx.memoryDreamRun.update({
      where: { id: row.id },
      data: { snapshot: null },
      select: { id: true },
    });
  }
}

export interface CommitDreamRunInput {
  spaceId: string;
  userId: string;
  scope: DreamScope;
  botId: string | null;
  threadId?: string | null;
  triggerReason: DreamTriggerReason;
  promptVersion: string;
  modelProvider?: string | null;
  modelId?: string | null;
  cursorFromSeq?: number | null;
  cursorToSeq?: number | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  expectedRevisions: DreamRevisions;
  expectedSyncedAt?: Readonly<Record<string, Date | null>>;
  expectedScratchpadUpdatedAt?: Readonly<Record<string, Date>>;
  plan: DreamPlan;
  consumedSignalRunIds?: readonly string[];
  consumedSignalCountsByRunId?: Readonly<Record<string, number>>;
  assertLease?: (tx: TransactionClient) => Promise<void>;
  today: string;
  endedBefore?: string;
  now?: Date;
  maxL1Bytes?: number;
  maxL2Bytes?: number;
  maxL2Count?: number;
}

export type CommitDreamRunResult =
  | {
      outcome: "applied" | "noop";
      runId: string;
      status: "applied" | "noop";
      stats: DreamRunStats;
      beforeRevisions: DreamRevisions;
      afterRevisions: DreamRevisions;
      snapshot: DreamSnapshot | null;
    }
  | {
      outcome: "conflict";
    }
  | {
      outcome: "rejected";
      rejectReason: string;
    };

function hasRevisionOrSyncConflict(
  scope: DreamScope,
  existingDocs: readonly RawDocumentRow[],
  expectedRevisions: DreamRevisions,
  expectedSyncedAt?: Readonly<Record<string, Date | null>>,
): boolean {
  const docsByPath = new Map(existingDocs.map((doc) => [doc.path, doc]));
  const prefix = `${scope}:`;
  const expectedByPath = new Map<string, number>();

  for (const [key, expectedRev] of Object.entries(expectedRevisions)) {
    const path = key.startsWith(prefix) ? key.slice(prefix.length) : key;
    expectedByPath.set(path, expectedRev);
    const liveDoc = docsByPath.get(path);
    const liveRev = liveDoc?.revision ?? 0;
    if (liveRev !== expectedRev) return true;
    if (expectedSyncedAt && key in expectedSyncedAt) {
      const expectedMs = expectedSyncedAt[key]?.getTime() ?? null;
      const liveMs = liveDoc?.entriesSyncedAt?.getTime() ?? null;
      if (liveMs !== expectedMs) return true;
    }
  }

  for (const doc of existingDocs) {
    if (doc.entriesSyncedAt === null || doc.entriesSyncedAt < doc.updatedAt) {
      return true;
    }
    if (!expectedByPath.has(doc.path)) {
      return true;
    }
  }

  return false;
}

function emptyStats(signalsEmitted = 0): DreamRunStats {
  return {
    added: 0,
    superseded: 0,
    promoted: 0,
    demoted: 0,
    archived: 0,
    retopicked: 0,
    scratchpadResolved: 0,
    signalsEmitted,
    signalsConsumed: 0,
  };
}

/**
 * Atomically validates optimistic locks, applies dream operations, captures pre-images
 * (including L1/L2 overflow demotions), re-projects Markdown documents, marks consumed
 * `sharedSignals`, records the `MemoryDreamRun` row, and prunes >30d snapshots.
 */
export async function commitMemoryDreamRun(
  prisma: PrismaClient,
  input: CommitDreamRunInput,
): Promise<CommitDreamRunResult> {
  const now = input.now ?? new Date();
  const endedBefore = input.endedBefore ?? input.today;
  const targetBotId = input.scope === "bot" ? input.botId : null;
  const maxL1Bytes = input.maxL1Bytes ?? botMemoryMaxBytes();
  const maxL2Bytes = input.maxL2Bytes ?? BOT_L2_MAX_BYTES;
  const maxL2Count = input.maxL2Count ?? BOT_L2_MAX_COUNT;
  const consumedIds = input.scope === "user" ? [...new Set(input.consumedSignalRunIds ?? [])] : [];

  await loadSpaceContentKeys(prisma, input.spaceId);

  try {
    return await runWithDreamSerializableRetry(prisma, async (tx) => {
      if (input.assertLease) {
        await input.assertLease(tx);
      }

      const existingDocs = await tx.memoryDocument.findMany({
        where: {
          spaceId: input.spaceId,
          scope: input.scope,
          botId: targetBotId,
        },
        orderBy: [{ updatedAt: "desc" }, { path: "asc" }],
      });

      if (
        hasRevisionOrSyncConflict(
          input.scope,
          existingDocs,
          input.expectedRevisions,
          input.expectedSyncedAt,
        )
      ) {
        return { outcome: "conflict" as const };
      }

      const scratchpadIds = [
        ...new Set(
          input.plan.operations.filter((op) => op.op === "resolve_scratchpad").map((op) => op.id),
        ),
      ];
      const scratchpadById = new Map<
        string,
        { id: string; title: string; status: string; notes: string; updatedAt: Date }
      >();
      if (scratchpadIds.length > 0 && targetBotId) {
        const items = await tx.scratchpadItem.findMany({
          where: { id: { in: scratchpadIds }, spaceId: input.spaceId, botId: targetBotId },
          select: { id: true, title: true, status: true, notes: true, updatedAt: true },
        });
        for (const item of items) scratchpadById.set(item.id, item);

        for (const spId of scratchpadIds) {
          const item = scratchpadById.get(spId);
          if (item?.status !== "open") {
            return { outcome: "conflict" as const };
          }
          const expectedUpdated = input.expectedScratchpadUpdatedAt?.[spId];
          if (expectedUpdated && item.updatedAt.getTime() !== expectedUpdated.getTime()) {
            return { outcome: "conflict" as const };
          }
        }
      }

      const beforeRevisions = buildRevisionMap(input.scope, existingDocs);
      const existingRows = await tx.memoryEntry.findMany({
        where: {
          spaceId: input.spaceId,
          scope: input.scope,
          botId: targetBotId,
          supersededById: null,
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      const workingEntries = existingRows.map(toEntryRecord);

      const headingByPath = new Map<string, string | null>();
      const nonDerivedPaths = new Set<string>([MEMORY_INDEX_PATH]);
      for (const doc of existingDocs) {
        if (doc.path !== MEMORY_LOG_PATH && doc.path !== MEMORY_ARCHIVE_PATH) {
          nonDerivedPaths.add(doc.path);
          headingByPath.set(doc.path, extractLeadingHeading(doc.content));
        }
      }
      for (const entry of workingEntries) {
        if (
          entry.kind === "profile" &&
          entry.documentPath !== MEMORY_LOG_PATH &&
          entry.documentPath !== MEMORY_ARCHIVE_PATH
        ) {
          nonDerivedPaths.add(entry.documentPath);
        }
      }
      const prevBytesByPath = new Map<string, number>();
      for (const path of nonDerivedPaths) {
        prevBytesByPath.set(
          path,
          byteLength(
            renderMemoryDocument(
              workingEntries.filter(
                (entry) =>
                  entry.tier === "hot" && entry.kind === "profile" && entry.documentPath === path,
              ),
              { path, heading: headingByPath.get(path) ?? null },
            ),
          ),
        );
      }

      const entryByShortId = new Map<string, MemoryEntryRecord>();
      for (const entry of workingEntries) {
        entryByShortId.set(entry.shortId, entry);
      }

      const createdEntries: MemoryEntryRecord[] = [];
      const createdEntryIds: string[] = [];
      const createdIdSet = new Set<string>();
      const preImages = new Map<string, MemoryEntryRecord>();
      const capturePreImage = (entry: MemoryEntryRecord) => {
        if (createdIdSet.has(entry.id) || preImages.has(entry.id)) return;
        preImages.set(entry.id, { ...entry });
      };

      const previousScratchpadItems: DreamSnapshotScratchpadItem[] = [];
      const dirtyPaths = new Set<string>();
      const stats = emptyStats(input.plan.sharedSignals.length);
      const postUpdatedAt: Record<string, string> = {};
      let maxTouchedUpdatedAtMs = 0;
      const trackUpdatedAt = (id: string, dt: Date) => {
        postUpdatedAt[id] = dt.toISOString();
        if (dt.getTime() > maxTouchedUpdatedAtMs) maxTouchedUpdatedAtMs = dt.getTime();
      };

      const shortIds = await createShortIdAllocator(tx, input.spaceId, input.scope, targetBotId);

      for (const op of input.plan.operations) {
        if (op.op === "add") {
          const content = normalizeMemoryLine(op.content);
          if (!content) continue;
          const topic = normalizeMemoryTopic(op.topic, MAX_BOT_MEMORY_TOPIC_LENGTH);
          const kind: MemoryEntryKind = input.scope === "user" ? "profile" : (op.kind ?? "profile");
          const docPath = kind === "log" ? MEMORY_LOG_PATH : MEMORY_INDEX_PATH;
          const { expiresAt, endsWhen } = parseUntil(op.until);
          const importance = importanceToNumber(op.importance);
          const tier: MemoryEntryTier =
            expiresAt && expiresAt < endedBefore ? "archived" : (op.tier ?? "hot");
          const key = normalizedEntryKey({ content, expiresAt, endsWhen });

          const duplicate = workingEntries.find(
            (entry) =>
              entry.supersededById === null &&
              (tier === "archived" ? entry.tier === "archived" : entry.tier !== "archived") &&
              entry.kind === kind &&
              entry.documentPath === docPath &&
              normalizedEntryKey(entry) === key,
          );
          if (duplicate) continue;

          const created = await tx.memoryEntry.create({
            data: {
              spaceId: input.spaceId,
              userId: input.userId,
              botId: targetBotId,
              scope: input.scope,
              documentPath: docPath,
              authorBotId: null,
              kind,
              tier,
              shortId: shortIds.next(),
              topic,
              content,
              savedDate: input.today,
              expiresAt,
              endsWhen,
              importance,
              hitCount: 0,
              lastUsedAt: null,
              sourceThreadId: input.threadId ?? null,
              createdAt: now,
            },
          });
          trackUpdatedAt(created.id, created.updatedAt);
          const record = toEntryRecord(created);
          workingEntries.push(record);
          entryByShortId.set(record.shortId, record);
          createdEntries.push(record);
          createdEntryIds.push(record.id);
          createdIdSet.add(record.id);
          dirtyPaths.add(docPath);
          if (tier === "cold" || tier === "archived") dirtyPaths.add(MEMORY_ARCHIVE_PATH);
          stats.added += 1;
          continue;
        }

        if (op.op === "supersede") {
          const targets = op.targetShortIds
            .map((shortId) => entryByShortId.get(shortId))
            .filter((entry): entry is MemoryEntryRecord =>
              Boolean(entry && entry.supersededById === null),
            );
          if (targets.length === 0) continue;

          const content = normalizeMemoryLine(op.content);
          if (!content) continue;
          for (const target of targets) capturePreImage(target);
          const lead = targets[0]!;
          const topic = op.topic?.trim()
            ? normalizeMemoryTopic(op.topic, MAX_BOT_MEMORY_TOPIC_LENGTH)
            : normalizeMemoryTopic(lead.topic);
          const kind: MemoryEntryKind = input.scope === "user" ? "profile" : (op.kind ?? lead.kind);
          const docPath =
            kind === "log"
              ? MEMORY_LOG_PATH
              : lead.documentPath === MEMORY_LOG_PATH || lead.documentPath === MEMORY_ARCHIVE_PATH
                ? MEMORY_INDEX_PATH
                : lead.documentPath;

          const { expiresAt, endsWhen } = resolveDreamSupersedeExpiry(
            targets,
            op.until,
            op.clearUntil,
          );

          const importance = op.importance
            ? importanceToNumber(op.importance)
            : Math.max(...targets.map((target) => target.importance));
          const tier: MemoryEntryTier =
            expiresAt && expiresAt < endedBefore ? "archived" : (op.tier ?? "hot");

          const created = await tx.memoryEntry.create({
            data: {
              spaceId: input.spaceId,
              userId: input.userId,
              botId: targetBotId,
              scope: input.scope,
              documentPath: docPath,
              authorBotId: null,
              kind,
              tier,
              shortId: shortIds.next(),
              topic,
              content,
              savedDate: input.today,
              expiresAt,
              endsWhen,
              importance,
              hitCount: 0,
              lastUsedAt: null,
              sourceThreadId: input.threadId ?? null,
              createdAt: now,
            },
          });
          trackUpdatedAt(created.id, created.updatedAt);
          const record = toEntryRecord(created);
          workingEntries.push(record);
          entryByShortId.set(record.shortId, record);
          createdEntries.push(record);
          createdEntryIds.push(record.id);
          createdIdSet.add(record.id);

          for (const target of targets) {
            const updated = await tx.memoryEntry.update({
              where: { id: target.id },
              data: { tier: "archived", supersededById: record.id },
            });
            trackUpdatedAt(target.id, updated.updatedAt);
            const wasArchive = target.tier === "cold" || target.tier === "archived";
            target.tier = "archived";
            target.supersededById = record.id;
            dirtyPaths.add(target.documentPath);
            if (wasArchive) dirtyPaths.add(MEMORY_ARCHIVE_PATH);
          }

          dirtyPaths.add(docPath);
          if (tier === "cold" || tier === "archived") dirtyPaths.add(MEMORY_ARCHIVE_PATH);
          stats.superseded += 1;
          continue;
        }

        if (op.op === "retopic") {
          const nextTopic = normalizeMemoryTopic(op.topic, MAX_BOT_MEMORY_TOPIC_LENGTH);
          for (const shortId of op.shortIds) {
            const target = entryByShortId.get(shortId);
            if (!target || target.supersededById !== null || target.topic === nextTopic) continue;
            capturePreImage(target);
            // `topic` is encrypted; always update individually by `{ where: { id } }`.
            const updated = await tx.memoryEntry.update({
              where: { id: target.id },
              data: { topic: nextTopic },
            });
            trackUpdatedAt(target.id, updated.updatedAt);
            target.topic = nextTopic;
            dirtyPaths.add(target.documentPath);
            if (target.tier === "cold" || target.tier === "archived") {
              dirtyPaths.add(MEMORY_ARCHIVE_PATH);
            }
            stats.retopicked += 1;
          }
          continue;
        }

        if (op.op === "promote") {
          const target = entryByShortId.get(op.shortId);
          if (!target || target.supersededById !== null || target.tier !== "cold") continue;
          capturePreImage(target);
          const nextDocPath =
            target.kind === "log"
              ? MEMORY_LOG_PATH
              : target.documentPath === MEMORY_ARCHIVE_PATH ||
                  target.documentPath === MEMORY_LOG_PATH
                ? MEMORY_INDEX_PATH
                : target.documentPath;
          const updated = await tx.memoryEntry.update({
            where: { id: target.id },
            data: { tier: "hot", documentPath: nextDocPath },
          });
          trackUpdatedAt(target.id, updated.updatedAt);
          dirtyPaths.add(target.documentPath);
          dirtyPaths.add(nextDocPath);
          dirtyPaths.add(MEMORY_ARCHIVE_PATH);
          target.tier = "hot";
          target.documentPath = nextDocPath;
          stats.promoted += 1;
          continue;
        }

        if (op.op === "demote") {
          const target = entryByShortId.get(op.shortId);
          if (!target || target.supersededById !== null || target.tier !== "hot") continue;
          capturePreImage(target);
          const updated = await tx.memoryEntry.update({
            where: { id: target.id },
            data: { tier: "cold" },
          });
          trackUpdatedAt(target.id, updated.updatedAt);
          target.tier = "cold";
          dirtyPaths.add(target.documentPath);
          dirtyPaths.add(MEMORY_ARCHIVE_PATH);
          stats.demoted += 1;
          continue;
        }

        if (op.op === "archive") {
          const target = entryByShortId.get(op.shortId);
          if (!target || target.supersededById !== null || target.tier === "archived") continue;
          capturePreImage(target);
          const updated = await tx.memoryEntry.update({
            where: { id: target.id },
            data: { tier: "archived" },
          });
          trackUpdatedAt(target.id, updated.updatedAt);
          target.tier = "archived";
          dirtyPaths.add(target.documentPath);
          dirtyPaths.add(MEMORY_ARCHIVE_PATH);
          stats.archived += 1;
          continue;
        }

        if (op.op === "resolve_scratchpad") {
          const item = scratchpadById.get(op.id);
          if (!item) continue;
          previousScratchpadItems.push({
            id: item.id,
            title: item.title,
            status: item.status,
            notes: item.notes,
            updatedAt: item.updatedAt.toISOString(),
          });
          const nextNotes = op.note?.trim()
            ? item.notes.trim()
              ? `${item.notes.trim()}\n${op.note.trim()}`
              : op.note.trim()
            : item.notes;
          const updated = await tx.scratchpadItem.update({
            where: { id: item.id },
            data: { status: op.status, notes: nextNotes },
          });
          trackUpdatedAt(item.id, updated.updatedAt);
          stats.scratchpadResolved += 1;
        }
      }

      await shortIds.persist();

      const activeEntries = workingEntries.filter((entry) => entry.supersededById === null);
      const expired = findExpiredEntries(activeEntries, endedBefore);
      for (const entry of expired) {
        capturePreImage(entry);
        const updated = await tx.memoryEntry.update({
          where: { id: entry.id },
          data: { tier: "archived" },
        });
        trackUpdatedAt(entry.id, updated.updatedAt);
        entry.tier = "archived";
        dirtyPaths.add(entry.documentPath);
        dirtyPaths.add(MEMORY_ARCHIVE_PATH);
        stats.archived += 1;
      }

      if (input.scope === "bot") {
        const logPartition = partitionBotLogEntries(activeEntries, {
          now,
          maxBytes: maxL2Bytes,
          maxCount: maxL2Count,
        });
        for (const entry of logPartition.demoted) {
          capturePreImage(entry);
          const updated = await tx.memoryEntry.update({
            where: { id: entry.id },
            data: { tier: "cold" },
          });
          trackUpdatedAt(entry.id, updated.updatedAt);
          entry.tier = "cold";
          dirtyPaths.add(MEMORY_LOG_PATH);
          dirtyPaths.add(MEMORY_ARCHIVE_PATH);
          stats.demoted += 1;
        }
        for (const entry of logPartition.promoted) {
          capturePreImage(entry);
          const updated = await tx.memoryEntry.update({
            where: { id: entry.id },
            data: { tier: "hot" },
          });
          trackUpdatedAt(entry.id, updated.updatedAt);
          entry.tier = "hot";
          dirtyPaths.add(MEMORY_LOG_PATH);
          dirtyPaths.add(MEMORY_ARCHIVE_PATH);
          stats.promoted += 1;
        }
      }

      const dirtyNonDerivedPaths = [...dirtyPaths].filter(
        (path) => path !== MEMORY_LOG_PATH && path !== MEMORY_ARCHIVE_PATH,
      );
      for (const docPath of dirtyNonDerivedPaths) {
        const prevBytes = prevBytesByPath.get(docPath) ?? 0;
        const effectiveCap = Math.max(maxL1Bytes, prevBytes);
        const l1Overflow = selectL1OverflowDemotions(activeEntries, {
          documentPath: docPath,
          maxBytes: maxL1Bytes,
          prevBytes,
          heading: headingByPath.get(docPath) ?? null,
        });
        if (l1Overflow.bytes > effectiveCap) {
          throw new DreamCommitRejectedError("critical_l1_budget_exceeded");
        }
        for (const entry of l1Overflow.demoted) {
          capturePreImage(entry);
          const updated = await tx.memoryEntry.update({
            where: { id: entry.id },
            data: { tier: "cold" },
          });
          trackUpdatedAt(entry.id, updated.updatedAt);
          entry.tier = "cold";
          dirtyPaths.add(docPath);
          dirtyPaths.add(MEMORY_ARCHIVE_PATH);
          stats.demoted += 1;
        }
      }

      if (dirtyPaths.size > 0) {
        await projectDocumentsInTx(tx, {
          spaceId: input.spaceId,
          userId: input.userId,
          scope: input.scope,
          botId: targetBotId,
          paths: dirtyPaths,
          entries: activeEntries,
          existingDocs,
          writeTime: now,
          sourceThreadId: input.threadId ?? undefined,
        });
      }

      const afterDocs =
        dirtyPaths.size > 0
          ? await tx.memoryDocument.findMany({
              where: { spaceId: input.spaceId, scope: input.scope, botId: targetBotId },
              orderBy: [{ updatedAt: "desc" }, { path: "asc" }],
            })
          : existingDocs;
      const afterRevisions = buildRevisionMap(input.scope, afterDocs);

      const mutated =
        createdEntryIds.length > 0 || preImages.size > 0 || previousScratchpadItems.length > 0;
      const status: "applied" | "noop" = mutated ? "applied" : "noop";

      const runCreatedAt = new Date(Math.max(now.getTime(), maxTouchedUpdatedAtMs));
      let actualConsumedRunIds: string[] = [];
      if (input.scope === "user" && consumedIds.length > 0) {
        const eligibleRuns = await tx.memoryDreamRun.findMany({
          where: {
            id: { in: consumedIds },
            spaceId: input.spaceId,
            scope: "bot",
            status: { in: ["applied", "noop"] },
            hasSharedSignals: true,
            sharedSignalsConsumedAt: null,
          },
          select: { id: true },
        });
        actualConsumedRunIds = eligibleRuns.map((row) => row.id);
        if (actualConsumedRunIds.length > 0) {
          await tx.memoryDreamRun.updateMany({
            where: {
              id: { in: actualConsumedRunIds },
              spaceId: input.spaceId,
              sharedSignalsConsumedAt: null,
            },
            data: { sharedSignalsConsumedAt: runCreatedAt },
          });
          stats.signalsConsumed = input.consumedSignalCountsByRunId
            ? actualConsumedRunIds.reduce(
                (sum, id) => sum + (input.consumedSignalCountsByRunId?.[id] ?? 1),
                0,
              )
            : actualConsumedRunIds.length;
        }
      }

      const committedAt = new Date(maxTouchedUpdatedAtMs || now.getTime());
      const snapshot: DreamSnapshot | null =
        status === "applied"
          ? {
              committedAt: committedAt.toISOString(),
              operations: input.plan.operations,
              createdEntryIds,
              createdEntries: createdEntries.map(serializeSnapshotEntry),
              previousEntries: [...preImages.values()].map(serializeSnapshotEntry),
              previousScratchpadItems,
              consumedSignalRunIds: actualConsumedRunIds,
              postUpdatedAt,
            }
          : null;

      const hasSharedSignals = input.plan.sharedSignals.length > 0;
      const run = await tx.memoryDreamRun.create({
        data: {
          spaceId: input.spaceId,
          userId: input.userId,
          scope: input.scope,
          botId: targetBotId,
          threadId: input.threadId ?? null,
          status,
          triggerReason: input.triggerReason,
          promptVersion: input.promptVersion,
          modelProvider: input.modelProvider ?? null,
          modelId: input.modelId ?? null,
          cursorFromSeq: input.cursorFromSeq ?? null,
          cursorToSeq: input.cursorToSeq ?? null,
          inputTokens: input.inputTokens ?? 0,
          outputTokens: input.outputTokens ?? 0,
          cacheReadTokens: input.cacheReadTokens ?? 0,
          stats,
          beforeRevisions,
          afterRevisions,
          hasSharedSignals,
          sharedSignals: hasSharedSignals ? JSON.stringify(input.plan.sharedSignals) : null,
          snapshot: snapshot ? JSON.stringify(snapshot) : null,
          createdAt: runCreatedAt,
        },
      });

      await pruneExpiredSnapshotsInTx(tx, {
        spaceId: input.spaceId,
        scope: input.scope,
        botId: targetBotId,
        now: runCreatedAt,
      });

      return {
        outcome: status,
        runId: run.id,
        status,
        stats,
        beforeRevisions,
        afterRevisions,
        snapshot,
      };
    });
  } catch (error) {
    if (error instanceof DreamCommitRejectedError) {
      return { outcome: "rejected", rejectReason: error.rejectReason };
    }
    throw error;
  }
}

export interface RecordFailedDreamRunInput {
  spaceId: string;
  userId: string;
  scope: DreamScope;
  botId: string | null;
  threadId?: string | null;
  status: "failed" | "rejected";
  triggerReason: DreamTriggerReason;
  rejectReason?: string | null;
  promptVersion: string;
  modelProvider?: string | null;
  modelId?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  now?: Date;
}

/** Records a failed or circuit-breaker-rejected run without advancing `cursorToSeq` or consuming signals. */
export async function recordFailedOrRejectedDreamRun(
  prisma: PrismaClient,
  input: RecordFailedDreamRunInput,
): Promise<{ runId: string }> {
  const now = input.now ?? new Date();
  const targetBotId = input.scope === "bot" ? input.botId : null;
  await loadSpaceContentKeys(prisma, input.spaceId);

  return runWithDreamSerializableRetry(prisma, async (tx) => {
    const run = await tx.memoryDreamRun.create({
      data: {
        spaceId: input.spaceId,
        userId: input.userId,
        scope: input.scope,
        botId: targetBotId,
        threadId: input.threadId ?? null,
        status: input.status,
        triggerReason: input.triggerReason,
        rejectReason: input.rejectReason ?? null,
        promptVersion: input.promptVersion,
        modelProvider: input.modelProvider ?? null,
        modelId: input.modelId ?? null,
        cursorFromSeq: null,
        cursorToSeq: null,
        inputTokens: input.inputTokens ?? 0,
        outputTokens: input.outputTokens ?? 0,
        cacheReadTokens: input.cacheReadTokens ?? 0,
        stats: emptyStats(0),
        hasSharedSignals: false,
        sharedSignals: null,
        snapshot: null,
        createdAt: now,
      },
    });

    await pruneExpiredSnapshotsInTx(tx, {
      spaceId: input.spaceId,
      scope: input.scope,
      botId: targetBotId,
      now,
    });

    return { runId: run.id };
  });
}
