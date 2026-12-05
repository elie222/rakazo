import { MEMORY_ARCHIVE_PATH, MEMORY_INDEX_PATH, MEMORY_LOG_PATH } from "@rakazo/contracts";
import { unescapePromptData } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  REMEMBER_AMBIGUOUS_OLD_TEXT_ERROR,
  REMEMBER_UNKNOWN_OLD_TEXT_ERROR,
} from "./memory-entry.prompt.js";
import {
  extractLeadingHeading,
  normalizedEntryContent,
  normalizedEntryKey,
  normalizeMemoryTopic,
  parseEntryLine,
  parseMemoryDocument,
  renderMemoryDocument,
} from "./memory-entry-parse.js";
import { comparePromptOrder } from "./memory-entry-scoring.js";
import type {
  MemoryEntryKind,
  MemoryEntryRecord,
  MemoryEntryScope,
  MemoryEntryTier,
} from "./types.js";

export type TransactionClient = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];
export type DbClient = Pick<PrismaClient, "memoryEntry" | "memoryDocument" | "memoryRevision"> & {
  bot?: Pick<PrismaClient["bot"], "findFirst" | "update">;
  space?: Pick<PrismaClient["space"], "findUnique" | "update">;
};

export interface SyncDocumentInput {
  id: string;
  spaceId: string;
  userId: string;
  botId: string | null;
  scope: string;
  path: string;
  content: string;
  updatedAt: Date;
}

export interface RawMemoryEntryRow {
  id: string;
  spaceId: string;
  userId: string;
  botId: string | null;
  scope: string;
  documentPath: string;
  authorBotId: string | null;
  kind: string;
  tier: string;
  shortId: string;
  topic: string;
  content: string;
  savedDate: string | null;
  expiresAt: string | null;
  endsWhen: string | null;
  importance: number;
  hitCount: number;
  lastUsedAt: Date | null;
  supersededById: string | null;
  sourceRunId: string | null;
  sourceThreadId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RawDocumentRow {
  id: string;
  spaceId: string;
  userId: string;
  botId: string | null;
  scope: string;
  path: string;
  content: string;
  revision: number;
  entriesSyncedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function toEntryRecord(row: RawMemoryEntryRow): MemoryEntryRecord {
  const scope: MemoryEntryScope = row.scope === "bot" ? "bot" : "user";
  const kind: MemoryEntryKind = row.kind === "log" ? "log" : "profile";
  const tier: MemoryEntryTier =
    row.tier === "cold" ? "cold" : row.tier === "archived" ? "archived" : "hot";
  return {
    id: row.id,
    spaceId: row.spaceId,
    userId: row.userId,
    botId: row.botId,
    scope,
    documentPath: row.documentPath,
    authorBotId: row.authorBotId,
    kind,
    tier,
    shortId: row.shortId,
    topic: row.topic,
    content: row.content,
    savedDate: row.savedDate,
    expiresAt: row.expiresAt,
    endsWhen: row.endsWhen,
    importance: row.importance,
    hitCount: row.hitCount,
    lastUsedAt: row.lastUsedAt,
    supersededById: row.supersededById,
    sourceRunId: row.sourceRunId,
    sourceThreadId: row.sourceThreadId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function parseShortIdSeq(shortId: string, prefix: "b" | "s"): number {
  if (!shortId.startsWith(prefix)) return 0;
  const suffix = shortId.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return 0;
  const num = Number(suffix);
  return Number.isSafeInteger(num) ? num : 0;
}

export interface ShortIdAllocator {
  next(): string;
  persist(): Promise<void>;
}

/**
 * Allocates monotonic never-reused `shortId` values (`b1, b2...` or `s1, s2...`),
 * backed by `Bot.lastMemoryShortId` / `Space.lastSharedMemoryShortId` so deleting
 * the highest-numbered tail entry never causes its ID to be reused.
 */
export async function createShortIdAllocator(
  db: DbClient,
  spaceId: string,
  scope: MemoryEntryScope,
  botId: string | null,
): Promise<ShortIdAllocator> {
  const prefix: "b" | "s" = scope === "bot" ? "b" : "s";
  const [existing, persistedCounter] = await Promise.all([
    db.memoryEntry.findMany({
      where: {
        spaceId,
        scope,
        botId: scope === "bot" ? botId : null,
      },
      select: { shortId: true },
    }),
    scope === "bot" && botId && db.bot
      ? db.bot
          .findFirst({ where: { id: botId, spaceId }, select: { lastMemoryShortId: true } })
          .then((row) => row?.lastMemoryShortId ?? 0)
      : scope === "user" && db.space
        ? db.space
            .findUnique({ where: { id: spaceId }, select: { lastSharedMemoryShortId: true } })
            .then((row) => row?.lastSharedMemoryShortId ?? 0)
        : Promise.resolve(0),
  ]);
  let maxSeq = persistedCounter;
  for (const row of existing) {
    const seq = parseShortIdSeq(row.shortId, prefix);
    if (seq > maxSeq) maxSeq = seq;
  }
  const initialMax = maxSeq;
  let allocated = false;
  return {
    next() {
      allocated = true;
      maxSeq += 1;
      return `${prefix}${maxSeq}`;
    },
    async persist() {
      if (!allocated || (maxSeq <= initialMax && maxSeq <= persistedCounter)) return;
      if (scope === "bot" && botId && db.bot) {
        await db.bot.update({
          where: { id: botId },
          data: { lastMemoryShortId: maxSeq },
        });
      } else if (scope === "user" && db.space) {
        await db.space.update({
          where: { id: spaceId },
          data: { lastSharedMemoryShortId: maxSeq },
        });
      }
    },
  };
}

/**
 * Hard-deletes the given entry IDs along with all transitive superseded ancestors
 * (`supersededById` chain) so deleting a replacement never resurrects old secrets.
 */
export async function deleteEntriesWithAncestors(
  db: DbClient,
  rootIds: readonly string[],
): Promise<number> {
  if (rootIds.length === 0) return 0;
  const allIds = new Set(rootIds);
  let frontier = [...allIds];
  while (frontier.length > 0) {
    const ancestors = await db.memoryEntry.findMany({
      where: { supersededById: { in: frontier } },
      select: { id: true },
    });
    const nextFrontier: string[] = [];
    for (const row of ancestors) {
      if (!allIds.has(row.id)) {
        allIds.add(row.id);
        nextFrontier.push(row.id);
      }
    }
    frontier = nextFrontier;
  }
  const { count } = await db.memoryEntry.deleteMany({
    where: { id: { in: [...allIds] } },
  });
  return count;
}

function looseNormalized(text: string): string {
  return text
    .replace(/[‘’‚‛′`]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

function closestMatchingContents(entries: readonly MemoryEntryRecord[], target: string): string[] {
  const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const wanted = words(target);
  return entries
    .map((entry) => ({
      content: entry.content,
      score: [...words(entry.content)].filter((word) => wanted.has(word)).length,
    }))
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, 3)
    .map(({ content }) => content);
}

/** Resolves an entry by `old_text` across exact, substring, and loose-punctuation tiers. */
export function resolveTargetByOldText(
  entries: readonly MemoryEntryRecord[],
  rawTarget: string,
): { entry: MemoryEntryRecord } | { error: string; closestEntries: string[] } {
  const unescaped = unescapePromptData(rawTarget).trim().replace(/\r\n/g, "\n");
  const strippedPrefix = unescaped.replace(/^\[(?:b|s)\d+\]\s+/, "");
  const parsedTarget = parseEntryLine(strippedPrefix);
  const cleanTarget = parsedTarget?.content ?? strippedPrefix;

  const tiers: Array<() => MemoryEntryRecord[]> = [
    () =>
      entries.filter((entry) => {
        const content = entry.content.trim();
        return content === unescaped || content === cleanTarget;
      }),
    () =>
      entries.filter(
        (entry) => entry.content.includes(unescaped) || entry.content.includes(cleanTarget),
      ),
    () => {
      const loose = looseNormalized(cleanTarget);
      if (!loose) return [];
      return entries.filter((entry) => looseNormalized(entry.content).includes(loose));
    },
  ];

  for (const tier of tiers) {
    const matches = tier();
    if (matches.length === 0) continue;
    if (matches.length === 1) return { entry: matches[0]! };
    return {
      error: REMEMBER_AMBIGUOUS_OLD_TEXT_ERROR,
      closestEntries: matches.slice(0, 3).map((entry) => entry.content),
    };
  }

  return {
    error: REMEMBER_UNKNOWN_OLD_TEXT_ERROR,
    closestEntries: closestMatchingContents(entries, cleanTarget),
  };
}

/** 3-step set reconciliation from one Markdown MemoryDocument to MemoryEntry rows. */
export async function syncDocumentInClient(
  db: DbClient,
  doc: SyncDocumentInput,
  defaultAuthorBotId: string | null,
): Promise<void> {
  // Re-read the live document inside the transaction so a stale snapshot never overwrites
  // or desyncs a concurrent `remember` / `memory/update` commit.
  const liveDoc = await db.memoryDocument.findFirst({
    where: { id: doc.id, spaceId: doc.spaceId },
  });
  if (!liveDoc) return;
  if (liveDoc.entriesSyncedAt && liveDoc.entriesSyncedAt >= liveDoc.updatedAt) {
    return;
  }

  const scope: MemoryEntryScope = liveDoc.scope === "bot" ? "bot" : "user";
  const botId = scope === "bot" ? liveDoc.botId : null;
  const isArchive = liveDoc.path === MEMORY_ARCHIVE_PATH;
  const isLog = scope === "bot" && liveDoc.path === MEMORY_LOG_PATH;

  const parsed = parseMemoryDocument(liveDoc.content);
  const existingRows = await db.memoryEntry.findMany({
    where: isArchive
      ? {
          spaceId: liveDoc.spaceId,
          scope,
          botId,
          tier: { in: ["cold", "archived"] },
          supersededById: null,
        }
      : isLog
        ? {
            spaceId: liveDoc.spaceId,
            scope,
            botId,
            documentPath: liveDoc.path,
            tier: "hot",
            kind: "log",
            supersededById: null,
          }
        : {
            spaceId: liveDoc.spaceId,
            scope,
            botId,
            documentPath: liveDoc.path,
            tier: "hot",
            supersededById: null,
          },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  const existing = existingRows.map(toEntryRecord);
  const matched = new Map<number, MemoryEntryRecord>();
  const matchedIds = new Set<string>();

  const runMatchPass = (
    keyForExisting: (row: MemoryEntryRecord) => string,
    keyForParsed: (entry: (typeof parsed.entries)[number]) => string,
  ) => {
    const byKey = new Map<string, MemoryEntryRecord[]>();
    for (const row of existing) {
      if (matchedIds.has(row.id)) continue;
      const key = keyForExisting(row);
      const queue = byKey.get(key);
      if (queue) queue.push(row);
      else byKey.set(key, [row]);
    }
    for (const [index, entry] of parsed.entries.entries()) {
      if (matched.has(index)) continue;
      const hit = byKey.get(keyForParsed(entry))?.shift();
      if (hit) {
        matched.set(index, hit);
        matchedIds.add(hit.id);
      }
    }
  };

  // Prefer same-topic matches before cross-topic fallback so identical lines under different headings never swap IDs.
  runMatchPass(
    (row) => `${normalizedEntryKey(row)}\0${normalizeMemoryTopic(row.topic)}`,
    (entry) => `${entry.normalizedKey}\0${entry.topic}`,
  );
  runMatchPass(
    (row) => normalizedEntryKey(row),
    (entry) => entry.normalizedKey,
  );
  runMatchPass(
    (row) => `${normalizedEntryContent(row.content)}\0${normalizeMemoryTopic(row.topic)}`,
    (entry) => `${entry.contentKey}\0${entry.topic}`,
  );
  runMatchPass(
    (row) => normalizedEntryContent(row.content),
    (entry) => entry.contentKey,
  );

  const shortIds = await createShortIdAllocator(db, liveDoc.spaceId, scope, botId);
  const toCreate: Array<{
    spaceId: string;
    userId: string;
    botId: string | null;
    scope: MemoryEntryScope;
    documentPath: string;
    authorBotId: string | null;
    kind: MemoryEntryKind;
    tier: MemoryEntryTier;
    shortId: string;
    topic: string;
    content: string;
    savedDate: string | null;
    expiresAt: string | null;
    endsWhen: string | null;
    importance: number;
  }> = [];

  for (const [index, entry] of parsed.entries.entries()) {
    const existingMatch = matched.get(index);
    if (existingMatch) {
      const contentOrMetadataChanged =
        existingMatch.content !== entry.content ||
        existingMatch.topic !== entry.topic ||
        existingMatch.savedDate !== entry.savedDate ||
        existingMatch.expiresAt !== entry.expiresAt ||
        existingMatch.endsWhen !== entry.endsWhen;
      if (contentOrMetadataChanged) {
        // Encrypted columns (`content`, `topic`, `endsWhen`) must always be updated by `{ where: { id } }`.
        await db.memoryEntry.update({
          where: { id: existingMatch.id },
          data: {
            content: entry.content,
            topic: entry.topic,
            savedDate: entry.savedDate,
            expiresAt: entry.expiresAt,
            endsWhen: entry.endsWhen,
          },
        });
      }
      continue;
    }

    toCreate.push({
      spaceId: liveDoc.spaceId,
      userId: liveDoc.userId,
      botId,
      scope,
      documentPath: liveDoc.path,
      authorBotId: defaultAuthorBotId,
      kind: isLog ? "log" : "profile",
      tier: isArchive ? "cold" : "hot",
      shortId: shortIds.next(),
      topic: entry.topic,
      content: entry.content,
      savedDate: entry.savedDate,
      expiresAt: entry.expiresAt,
      endsWhen: entry.endsWhen,
      importance: 60,
    });
  }

  const removedIds = existing.filter((row) => !matchedIds.has(row.id)).map((row) => row.id);

  if (removedIds.length > 0) {
    await deleteEntriesWithAncestors(db, removedIds);
  }

  if (toCreate.length > 0) {
    await db.memoryEntry.createMany({
      data: toCreate,
    });
  }
  await shortIds.persist();

  await db.memoryDocument.update({
    where: { id: liveDoc.id },
    data: {
      entriesSyncedAt: liveDoc.updatedAt,
      updatedAt: liveDoc.updatedAt,
    },
  });
}

function isDerivedProjectionOnly(path: string): boolean {
  return path === MEMORY_LOG_PATH || path === MEMORY_ARCHIVE_PATH;
}

/** Projects MemoryEntry rows back to clean MemoryDocument rows (and MemoryRevision for non-derived docs). */
export async function projectDocumentsInTx(
  tx: TransactionClient,
  params: {
    spaceId: string;
    userId: string;
    scope: MemoryEntryScope;
    botId: string | null;
    paths: ReadonlySet<string>;
    entries: readonly MemoryEntryRecord[];
    existingDocs: readonly RawDocumentRow[];
    writeTime: Date;
    sourceRunId?: string;
    sourceThreadId?: string;
  },
): Promise<void> {
  const docsByPath = new Map(params.existingDocs.map((doc) => [doc.path, doc]));

  for (const path of params.paths) {
    if (params.scope === "user" && path === MEMORY_LOG_PATH) continue;

    const existingDoc = docsByPath.get(path);
    const heading = existingDoc ? extractLeadingHeading(existingDoc.content) : null;
    const targetEntries = params.entries
      .filter((entry) => {
        if (entry.supersededById !== null) return false;
        if (path === MEMORY_ARCHIVE_PATH) {
          return entry.tier === "cold" || entry.tier === "archived";
        }
        if (path === MEMORY_LOG_PATH) {
          return entry.tier === "hot" && entry.kind === "log";
        }
        if (path === MEMORY_INDEX_PATH) {
          return (
            entry.tier === "hot" &&
            entry.kind === "profile" &&
            entry.documentPath === MEMORY_INDEX_PATH
          );
        }
        return entry.tier === "hot" && entry.documentPath === path;
      })
      .sort(comparePromptOrder);

    const rendered = renderMemoryDocument(targetEntries, { path, heading });

    if (isDerivedProjectionOnly(path) && targetEntries.length === 0) {
      if (existingDoc) {
        await tx.memoryDocument.deleteMany({
          where: { id: existingDoc.id },
        });
      }
      continue;
    }

    if (!existingDoc) {
      if (!rendered) continue;
      const created = await tx.memoryDocument.create({
        data: {
          spaceId: params.spaceId,
          userId: params.userId,
          botId: params.scope === "bot" ? params.botId : null,
          scope: params.scope,
          path,
          content: rendered,
          entriesSyncedAt: params.writeTime,
          updatedAt: params.writeTime,
        },
      });
      if (!isDerivedProjectionOnly(path)) {
        await tx.memoryRevision.create({
          data: {
            documentId: created.id,
            revision: created.revision,
            content: rendered,
            sourceRunId: params.sourceRunId,
            sourceThreadId: params.sourceThreadId,
          },
        });
      }
      continue;
    }

    if (existingDoc.content === rendered) {
      if (
        existingDoc.entriesSyncedAt === null ||
        existingDoc.entriesSyncedAt < existingDoc.updatedAt
      ) {
        await tx.memoryDocument.update({
          where: { id: existingDoc.id },
          data: {
            entriesSyncedAt: existingDoc.updatedAt,
            updatedAt: existingDoc.updatedAt,
          },
        });
      }
      continue;
    }

    const nextRevision = existingDoc.revision + 1;
    await tx.memoryDocument.update({
      where: { id: existingDoc.id },
      data: {
        content: rendered,
        revision: nextRevision,
        entriesSyncedAt: params.writeTime,
        updatedAt: params.writeTime,
      },
    });
    if (!isDerivedProjectionOnly(path)) {
      await tx.memoryRevision.create({
        data: {
          documentId: existingDoc.id,
          revision: nextRevision,
          content: rendered,
          sourceRunId: params.sourceRunId,
          sourceThreadId: params.sourceThreadId,
        },
      });
    }
  }
}
