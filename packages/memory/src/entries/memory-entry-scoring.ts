import { MEMORY_INDEX_PATH, MEMORY_LOG_PATH } from "@rakazo/contracts";
import { byteLength } from "@rakazo/core";
import { botMemoryMaxBytes } from "@rakazo/core/node/bot-memory-limit";
import { isIsoDate, renderMemoryDocument } from "./memory-entry-parse.js";
import type { MemoryEntryRecord, MemoryImportanceLevel } from "./types.js";

export const IMPORTANCE_VALUES: Record<MemoryImportanceLevel, number> = {
  critical: 95,
  normal: 60,
  low: 30,
};

export const BOT_L2_MAX_COUNT = 25;
export const BOT_L2_MAX_BYTES = 3072;
export const BOT_L2_HALF_LIFE_DAYS = 14;
const MS_PER_DAY = 86_400_000;
const STALE_LOW_CANDIDATE_DAYS = 30;
export const PROMOTE_MIN_HITS = 2;

export function importanceToNumber(level?: MemoryImportanceLevel): number {
  return level ? IMPORTANCE_VALUES[level] : IMPORTANCE_VALUES.normal;
}

export function importanceToLabel(value: number): MemoryImportanceLevel {
  if (value >= IMPORTANCE_VALUES.critical) return "critical";
  if (value <= IMPORTANCE_VALUES.low) return "low";
  return "normal";
}

/** Stable prompt order inside a section: oldest created first, then id ascending. */
export function comparePromptOrder(left: MemoryEntryRecord, right: MemoryEntryRecord): number {
  const createdDiff = left.createdAt.getTime() - right.createdAt.getTime();
  if (createdDiff !== 0) return createdDiff;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

/** Finds non-superseded active entries whose explicit `expiresAt` date is before `endedBefore`. */
export function findExpiredEntries(
  entries: readonly MemoryEntryRecord[],
  endedBefore: string,
): MemoryEntryRecord[] {
  return entries.filter(
    (entry) =>
      entry.supersededById === null &&
      entry.tier !== "archived" &&
      entry.expiresAt !== null &&
      entry.expiresAt < endedBefore,
  );
}

/** Computes Bot L2 retention score: `importance * exp(-ln2 * ageDays / 14)`. */
export function scoreBotLogEntry(entry: MemoryEntryRecord, now: Date): number {
  const referenceMs =
    entry.savedDate && isIsoDate(entry.savedDate)
      ? Date.parse(`${entry.savedDate}T00:00:00Z`)
      : entry.createdAt.getTime();
  const ageDays = Math.max(0, (now.getTime() - referenceMs) / MS_PER_DAY);
  return entry.importance * Math.exp((-Math.LN2 * ageDays) / BOT_L2_HALF_LIFE_DAYS);
}

export interface BotLogPartitionResult {
  hot: MemoryEntryRecord[];
  cold: MemoryEntryRecord[];
  demoted: MemoryEntryRecord[];
  promoted: MemoryEntryRecord[];
}

/** Partitions Bot L2 (`scope="bot", kind="log"`) entries into Top 25 & <= 3072 UTF-8 bytes hot vs cold. */
export function partitionBotLogEntries(
  entries: readonly MemoryEntryRecord[],
  options: { now: Date; maxCount?: number; maxBytes?: number },
): BotLogPartitionResult {
  const maxCount = options.maxCount ?? BOT_L2_MAX_COUNT;
  const maxBytes = options.maxBytes ?? BOT_L2_MAX_BYTES;
  const activeLogs = entries.filter(
    (entry) =>
      entry.scope === "bot" &&
      entry.kind === "log" &&
      entry.tier !== "archived" &&
      entry.supersededById === null,
  );

  const ranked = [...activeLogs].sort((left, right) => {
    const scoreDiff = scoreBotLogEntry(right, options.now) - scoreBotLogEntry(left, options.now);
    if (scoreDiff !== 0) return scoreDiff;
    const createdDiff = right.createdAt.getTime() - left.createdAt.getTime();
    if (createdDiff !== 0) return createdDiff;
    if (left.id === right.id) return 0;
    return right.id < left.id ? -1 : 1;
  });

  const hot: MemoryEntryRecord[] = [];
  const cold: MemoryEntryRecord[] = [];

  for (const entry of ranked) {
    if (hot.length >= maxCount) {
      cold.push(entry);
      continue;
    }
    const candidateHot = [...hot, entry].sort(comparePromptOrder);
    const projectedBytes = byteLength(
      renderMemoryDocument(candidateHot, { path: MEMORY_LOG_PATH }),
    );
    if (projectedBytes <= maxBytes) {
      hot.push(entry);
    } else {
      cold.push(entry);
    }
  }

  hot.sort(comparePromptOrder);
  const demoted = cold.filter((entry) => entry.tier === "hot").sort(comparePromptOrder);
  const promoted = hot.filter((entry) => entry.tier === "cold").sort(comparePromptOrder);

  return { hot, cold, demoted, promoted };
}

function compareEvictionPriority(left: MemoryEntryRecord, right: MemoryEntryRecord): number {
  if (left.importance !== right.importance) return left.importance - right.importance;
  if (left.hitCount !== right.hitCount) return left.hitCount - right.hitCount;
  const leftUsed = left.lastUsedAt?.getTime() ?? 0;
  const rightUsed = right.lastUsedAt?.getTime() ?? 0;
  if (leftUsed !== rightUsed) return leftUsed - rightUsed;
  const createdDiff = left.createdAt.getTime() - right.createdAt.getTime();
  if (createdDiff !== 0) return createdDiff;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

export interface L1OverflowResult {
  hot: MemoryEntryRecord[];
  demoted: MemoryEntryRecord[];
  bytes: number;
}

/**
 * Enforces L1 (`profile`, `MEMORY.md` or another non-derived doc) net-overflow demotion for a
 * single scope (`bot` or `user`). Protects `critical` (95) entries from ordinary eviction and
 * preserves shrinks on legacy docs already above `maxBytes` when `prevBytes` is provided.
 */
export function selectL1OverflowDemotions(
  entries: readonly MemoryEntryRecord[],
  options: {
    documentPath?: string;
    maxBytes?: number;
    prevBytes?: number;
    heading?: string | null;
  } = {},
): L1OverflowResult {
  const documentPath = options.documentPath ?? MEMORY_INDEX_PATH;
  // Keep hot L1 bounded at the default 4 KiB cap; overflow spills to ARCHIVE.md for search_memory.
  const maxBytes = options.maxBytes ?? botMemoryMaxBytes();
  const effectiveCap = Math.max(maxBytes, options.prevBytes ?? 0);

  const hot = entries
    .filter(
      (entry) =>
        entry.tier === "hot" &&
        entry.kind === "profile" &&
        entry.documentPath === documentPath &&
        entry.supersededById === null,
    )
    .sort(comparePromptOrder);

  const measure = (list: readonly MemoryEntryRecord[]) =>
    byteLength(
      renderMemoryDocument(list, {
        path: documentPath,
        heading: options.heading,
      }),
    );

  let currentBytes = measure(hot);
  if (currentBytes <= effectiveCap) {
    return { hot, demoted: [], bytes: currentBytes };
  }

  const evictable = hot
    .filter((entry) => entry.importance < IMPORTANCE_VALUES.critical)
    .sort(compareEvictionPriority);
  const demotedIds = new Set<string>();
  const demoted: MemoryEntryRecord[] = [];
  let remaining = hot;

  for (const candidate of evictable) {
    if (currentBytes <= effectiveCap) break;
    demotedIds.add(candidate.id);
    demoted.push(candidate);
    remaining = hot.filter((entry) => !demotedIds.has(entry.id));
    currentBytes = measure(remaining);
  }

  return { hot: remaining, demoted, bytes: currentBytes };
}

export interface DreamingCandidates {
  expired: MemoryEntryRecord[];
  demoteToCold: MemoryEntryRecord[];
  promoteToHot: MemoryEntryRecord[];
}

/** Pure candidate sieve for M4 Dreaming: identifies expired, demotion, and promotion candidates. */
export function sieveDreamingCandidates(
  entries: readonly MemoryEntryRecord[],
  options: {
    now: Date;
    endedBefore?: string;
    maxL1Bytes?: number;
    maxL2Bytes?: number;
    maxL2Count?: number;
    botHeading?: string | null;
    sharedHeading?: string | null;
  },
): DreamingCandidates {
  const endedBefore = options.endedBefore ?? options.now.toISOString().slice(0, 10);
  const expired = findExpiredEntries(entries, endedBefore);
  const expiredIds = new Set(expired.map((entry) => entry.id));

  const nonExpired = entries.filter((entry) => !expiredIds.has(entry.id));
  const logPartition = partitionBotLogEntries(nonExpired, {
    now: options.now,
    maxBytes: options.maxL2Bytes,
    maxCount: options.maxL2Count,
  });
  const botL1Overflow = selectL1OverflowDemotions(
    nonExpired.filter((entry) => entry.scope === "bot"),
    { maxBytes: options.maxL1Bytes, heading: options.botHeading },
  );
  const sharedL1Overflow = selectL1OverflowDemotions(
    nonExpired.filter((entry) => entry.scope === "user"),
    { maxBytes: options.maxL1Bytes, heading: options.sharedHeading },
  );

  const staleCutoffMs = options.now.getTime() - STALE_LOW_CANDIDATE_DAYS * MS_PER_DAY;
  const staleLow = nonExpired.filter(
    (entry) =>
      entry.tier === "hot" &&
      entry.supersededById === null &&
      entry.importance <= IMPORTANCE_VALUES.low &&
      entry.hitCount === 0 &&
      entry.createdAt.getTime() <= staleCutoffMs &&
      (entry.lastUsedAt === null || entry.lastUsedAt.getTime() <= staleCutoffMs),
  );

  const demoteMap = new Map<string, MemoryEntryRecord>();
  for (const entry of [
    ...logPartition.demoted,
    ...botL1Overflow.demoted,
    ...sharedL1Overflow.demoted,
    ...staleLow,
  ]) {
    demoteMap.set(entry.id, entry);
  }

  const promoteToHot = nonExpired
    .filter(
      (entry) =>
        entry.tier === "cold" &&
        entry.supersededById === null &&
        (entry.hitCount >= PROMOTE_MIN_HITS || entry.importance >= IMPORTANCE_VALUES.critical),
    )
    .sort((left, right) => {
      if (right.importance !== left.importance) return right.importance - left.importance;
      if (right.hitCount !== left.hitCount) return right.hitCount - left.hitCount;
      const rightUsed = right.lastUsedAt?.getTime() ?? 0;
      const leftUsed = left.lastUsedAt?.getTime() ?? 0;
      if (rightUsed !== leftUsed) return rightUsed - leftUsed;
      return comparePromptOrder(left, right);
    });

  return {
    expired,
    demoteToCold: [...demoteMap.values()],
    promoteToHot,
  };
}
