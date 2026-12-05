import { MEMORY_ARCHIVE_PATH, MEMORY_INDEX_PATH, MEMORY_LOG_PATH } from "@rakazo/contracts";
import { byteLength, unescapePromptData } from "@rakazo/core";
import { botMemoryMaxBytes } from "@rakazo/core/node/bot-memory-limit";
import {
  rememberAddMissingContentError,
  rememberCriticalOverflowError,
  rememberEntryNotSeenError,
  rememberMissingTargetError,
  rememberOldTextFailureError,
  rememberOperationPrefix,
  rememberReplaceMissingContentError,
  rememberSharedOwnershipError,
  rememberUnknownIdError,
} from "./memory-entry.prompt.js";
import {
  extractLeadingHeading,
  MAX_BOT_MEMORY_TOPIC_LENGTH,
  normalizedEntryKey,
  normalizeMemoryTopic,
  parseUntil,
  renderMemoryDocument,
} from "./memory-entry-parse.js";
import type { RawDocumentRow, TransactionClient } from "./memory-entry-reconcile.js";
import {
  createShortIdAllocator,
  deleteEntriesWithAncestors,
  projectDocumentsInTx,
  resolveTargetByOldText,
  toEntryRecord,
} from "./memory-entry-reconcile.js";
import {
  BOT_L2_MAX_BYTES,
  BOT_L2_MAX_COUNT,
  findExpiredEntries,
  importanceToNumber,
  partitionBotLogEntries,
  selectL1OverflowDemotions,
} from "./memory-entry-scoring.js";
import type {
  ApplyEntriesOptions,
  ApplyEntriesResult,
  MemoryEntryKind,
  MemoryEntryRecord,
  MemoryEntryTier,
} from "./types.js";

function normalizeSeenSet(seen?: ReadonlySet<string> | readonly string[]): Set<string> {
  return seen ? new Set(seen) : new Set();
}

function isClearUntilValue(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed === "" || /^(?:none|clear|never|permanent)$/i.test(trimmed);
}

function resolveReplaceUntil(
  rawUntil: string | undefined,
  target: Pick<MemoryEntryRecord, "expiresAt" | "endsWhen">,
): { expiresAt: string | null; endsWhen: string | null } {
  if (rawUntil === undefined) {
    return { expiresAt: target.expiresAt, endsWhen: target.endsWhen };
  }
  if (isClearUntilValue(rawUntil)) {
    return { expiresAt: null, endsWhen: null };
  }
  return parseUntil(rawUntil);
}

/**
 * Executes `applyOperations` inside an already-open Serializable transaction after `ensureSynced`:
 * validates all operations before mutating DB, enforces `seenEntryIds` & Shared isolation,
 * maintains monotonic `shortId`s, applies scoring/overflow demotion, and projects clean Markdown.
 */
export async function applyEntriesInTx(
  tx: TransactionClient,
  options: ApplyEntriesOptions,
  existingDocs: readonly RawDocumentRow[],
): Promise<ApplyEntriesResult> {
  const now = options.now ?? new Date();
  const endedBefore = options.endedBefore ?? options.today;
  const rawRequestedPath = options.documentPath?.trim() || MEMORY_INDEX_PATH;
  // Never let callers invent new document names to bypass the L1 size cap.
  const requestedPath =
    rawRequestedPath !== MEMORY_INDEX_PATH &&
    rawRequestedPath !== MEMORY_LOG_PATH &&
    !existingDocs.some((doc) => doc.path === rawRequestedPath)
      ? MEMORY_INDEX_PATH
      : rawRequestedPath;
  const targetBotId = options.scope === "bot" ? options.botId : null;
  const maxL1Bytes = options.maxL1Bytes ?? botMemoryMaxBytes();
  const maxL2Bytes = options.maxL2Bytes ?? BOT_L2_MAX_BYTES;
  const maxL2Count = options.maxL2Count ?? BOT_L2_MAX_COUNT;

  const existingRows = await tx.memoryEntry.findMany({
    where: {
      spaceId: options.spaceId,
      scope: options.scope,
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

  const shortIds = await createShortIdAllocator(tx, options.spaceId, options.scope, targetBotId);
  const workingSeenIds = normalizeSeenSet(options.seenEntryIds);

  const stagedCreates: MemoryEntryRecord[] = [];
  const stagedReplaces: Array<{ previous: MemoryEntryRecord; current: MemoryEntryRecord }> = [];
  const stagedRemovals: MemoryEntryRecord[] = [];
  const promotedExistingIds = new Set<string>();
  const alreadySavedEntries: Array<{ id: string; content: string }> = [];
  const dirtyPaths = new Set<string>();
  let tempIdCounter = 0;

  const nextTempId = () => {
    tempIdCounter += 1;
    return `__staged_${tempIdCounter}`;
  };

  for (const [index, operation] of options.operations.entries()) {
    const prefix = rememberOperationPrefix(index, options.operations.length);

    if (operation.action === "add") {
      const content = unescapePromptData(operation.content)
        .replace(/\r?\n+/g, " ")
        .trim();
      if (!content) {
        return { ok: false, error: rememberAddMissingContentError(prefix) };
      }
      const topic = normalizeMemoryTopic(
        operation.topic ? unescapePromptData(operation.topic) : undefined,
        MAX_BOT_MEMORY_TOPIC_LENGTH,
      );
      const kind: MemoryEntryKind =
        options.scope === "user"
          ? "profile"
          : (operation.kind ?? (requestedPath === MEMORY_LOG_PATH ? "log" : "profile"));
      const docPath =
        kind === "log"
          ? MEMORY_LOG_PATH
          : requestedPath === MEMORY_LOG_PATH || requestedPath === MEMORY_ARCHIVE_PATH
            ? MEMORY_INDEX_PATH
            : requestedPath;
      const { expiresAt, endsWhen } = parseUntil(operation.until);
      const importance = importanceToNumber(operation.importance);
      const key = normalizedEntryKey({ content, expiresAt, endsWhen });

      const tier: MemoryEntryTier = expiresAt && expiresAt < endedBefore ? "archived" : "hot";
      const duplicate = workingEntries.find(
        (entry) =>
          entry.supersededById === null &&
          (tier === "archived" ? entry.tier === "archived" : entry.tier !== "archived") &&
          entry.kind === kind &&
          entry.documentPath === docPath &&
          normalizedEntryKey(entry) === key,
      );
      if (duplicate) {
        const canPromoteDuplicate =
          duplicate.tier === "cold" &&
          (!expiresAt || expiresAt >= endedBefore) &&
          !(
            options.scope === "user" &&
            duplicate.authorBotId !== null &&
            duplicate.authorBotId !== options.botId
          );
        if (canPromoteDuplicate) {
          duplicate.tier = "hot";
          duplicate.savedDate = options.today;
          promotedExistingIds.add(duplicate.id);
          dirtyPaths.add(docPath);
          dirtyPaths.add(MEMORY_ARCHIVE_PATH);
        }
        alreadySavedEntries.push({ id: duplicate.id, content: duplicate.content });
        workingSeenIds.add(duplicate.id);
        continue;
      }

      const newEntry: MemoryEntryRecord = {
        id: nextTempId(),
        spaceId: options.spaceId,
        userId: options.userId,
        botId: targetBotId,
        scope: options.scope,
        documentPath: docPath,
        authorBotId: options.scope === "user" ? options.botId : null,
        kind,
        tier,
        shortId: shortIds.next(),
        topic,
        content,
        savedDate: options.today,
        expiresAt,
        endsWhen,
        importance,
        hitCount: 0,
        lastUsedAt: null,
        supersededById: null,
        sourceRunId: options.sourceRunId ?? null,
        sourceThreadId: options.sourceThreadId ?? null,
        createdAt: now,
        updatedAt: now,
      };
      workingEntries.push(newEntry);
      stagedCreates.push(newEntry);
      workingSeenIds.add(newEntry.id);
      dirtyPaths.add(docPath);
      if (tier === "archived") dirtyPaths.add(MEMORY_ARCHIVE_PATH);
      continue;
    }

    let target: MemoryEntryRecord | undefined;
    const activeCandidates = workingEntries.filter((entry) => entry.supersededById === null);
    if (operation.id?.trim()) {
      const cleanId = operation.id
        .trim()
        .replace(/^\[(.+)\]$/, "$1")
        .toLowerCase();
      target = activeCandidates.find((entry) => entry.shortId.toLowerCase() === cleanId);
      if (!target) {
        return {
          ok: false,
          error: rememberUnknownIdError(prefix, operation.id.trim()),
        };
      }
    } else if (operation.old_text?.trim()) {
      const seenCandidates = activeCandidates.filter((entry) => workingSeenIds.has(entry.id));
      const resolved = resolveTargetByOldText(seenCandidates, operation.old_text);
      if ("error" in resolved) {
        return {
          ok: false,
          error: rememberOldTextFailureError(prefix, resolved.error),
          closestEntries: resolved.closestEntries,
        };
      }
      target = resolved.entry;
    } else {
      return {
        ok: false,
        error: rememberMissingTargetError(prefix, operation.action),
      };
    }

    if (!workingSeenIds.has(target.id)) {
      return {
        ok: false,
        error: rememberEntryNotSeenError(prefix, target.shortId),
      };
    }

    if (
      options.scope === "user" &&
      target.authorBotId !== null &&
      target.authorBotId !== options.botId
    ) {
      return {
        ok: false,
        error: rememberSharedOwnershipError(prefix, target.shortId),
      };
    }

    if (operation.action === "remove") {
      const queue: MemoryEntryRecord[] = [target];
      const visited = new Set<string>([target.id]);
      while (queue.length > 0) {
        const current = queue.shift()!;
        workingSeenIds.delete(current.id);
        promotedExistingIds.delete(current.id);
        const workIdx = workingEntries.findIndex((entry) => entry.id === current.id);
        if (workIdx >= 0) workingEntries.splice(workIdx, 1);

        dirtyPaths.add(current.documentPath);
        if (current.tier === "cold" || current.tier === "archived") {
          dirtyPaths.add(MEMORY_ARCHIVE_PATH);
        }

        if (current.id.startsWith("__staged_")) {
          const stagedIdx = stagedCreates.findIndex((entry) => entry.id === current.id);
          if (stagedIdx >= 0) stagedCreates.splice(stagedIdx, 1);
          for (let i = stagedReplaces.length - 1; i >= 0; i -= 1) {
            if (stagedReplaces[i]?.current.id === current.id) {
              const supersededPrev = stagedReplaces[i]!.previous;
              stagedReplaces.splice(i, 1);
              if (!visited.has(supersededPrev.id)) {
                visited.add(supersededPrev.id);
                queue.push(supersededPrev);
              }
            }
          }
        } else if (!stagedRemovals.some((entry) => entry.id === current.id)) {
          stagedRemovals.push(current);
        }
      }
      continue;
    }

    const nextContent = unescapePromptData(operation.content)
      .replace(/\r?\n+/g, " ")
      .trim();
    if (!nextContent) {
      return {
        ok: false,
        error: rememberReplaceMissingContentError(prefix),
      };
    }

    const nextTopic = operation.topic?.trim()
      ? normalizeMemoryTopic(unescapePromptData(operation.topic), MAX_BOT_MEMORY_TOPIC_LENGTH)
      : normalizeMemoryTopic(target.topic);
    const nextKind: MemoryEntryKind =
      options.scope === "user" ? "profile" : (operation.kind ?? target.kind);
    const nextPath =
      nextKind === "log"
        ? MEMORY_LOG_PATH
        : target.documentPath === MEMORY_LOG_PATH || target.documentPath === MEMORY_ARCHIVE_PATH
          ? MEMORY_INDEX_PATH
          : target.documentPath;
    const { expiresAt, endsWhen } = resolveReplaceUntil(operation.until, target);
    const nextImportance = operation.importance
      ? importanceToNumber(operation.importance)
      : target.importance;
    const nextTier: MemoryEntryTier = expiresAt && expiresAt < endedBefore ? "archived" : "hot";

    const replacement: MemoryEntryRecord = {
      id: nextTempId(),
      spaceId: options.spaceId,
      userId: options.userId,
      botId: targetBotId,
      scope: options.scope,
      documentPath: nextPath,
      authorBotId: options.scope === "user" ? options.botId : null,
      kind: nextKind,
      tier: nextTier,
      shortId: shortIds.next(),
      topic: nextTopic,
      content: nextContent,
      savedDate: options.today,
      expiresAt,
      endsWhen,
      importance: nextImportance,
      hitCount: 0,
      lastUsedAt: null,
      supersededById: null,
      sourceRunId: options.sourceRunId ?? null,
      sourceThreadId: options.sourceThreadId ?? null,
      createdAt: now,
      updatedAt: now,
    };

    const wasInArchive = target.tier === "cold" || target.tier === "archived";
    target.tier = "archived";
    target.supersededById = replacement.id;
    workingEntries.push(replacement);
    stagedCreates.push(replacement);
    stagedReplaces.push({ previous: target, current: replacement });
    workingSeenIds.add(replacement.id);
    dirtyPaths.add(target.documentPath);
    dirtyPaths.add(nextPath);
    if (wasInArchive || nextTier === "archived") {
      dirtyPaths.add(MEMORY_ARCHIVE_PATH);
    }
  }

  const dirtyNonDerivedPaths = [...dirtyPaths].filter(
    (path) => path !== MEMORY_LOG_PATH && path !== MEMORY_ARCHIVE_PATH,
  );
  if (dirtyNonDerivedPaths.length > 0) {
    const simulatedActive = workingEntries.filter(
      (entry) =>
        entry.supersededById === null &&
        entry.tier !== "archived" &&
        !(entry.expiresAt && entry.expiresAt < endedBefore),
    );
    for (const docPath of dirtyNonDerivedPaths) {
      const prevBytes = prevBytesByPath.get(docPath) ?? 0;
      const effectiveCap = Math.max(maxL1Bytes, prevBytes);
      const simulatedOverflow = selectL1OverflowDemotions(simulatedActive, {
        documentPath: docPath,
        maxBytes: maxL1Bytes,
        prevBytes,
        heading: headingByPath.get(docPath) ?? null,
      });
      if (simulatedOverflow.bytes > effectiveCap) {
        return {
          ok: false,
          error: rememberCriticalOverflowError(docPath, effectiveCap),
        };
      }
    }
  }

  if (stagedRemovals.length > 0) {
    await deleteEntriesWithAncestors(
      tx,
      stagedRemovals.map((entry) => entry.id),
    );
  }

  for (const id of promotedExistingIds) {
    await tx.memoryEntry.update({
      where: { id },
      data: { tier: "hot", savedDate: options.today },
    });
  }

  const recordById = new Map<string, MemoryEntryRecord>(
    workingEntries
      .filter((entry) => !entry.id.startsWith("__staged_"))
      .map((entry) => [entry.id, entry]),
  );
  const tempToRealId = new Map<string, string>();
  const createdRecords: MemoryEntryRecord[] = [];
  for (const staged of stagedCreates) {
    const created = await tx.memoryEntry.create({
      data: {
        spaceId: staged.spaceId,
        userId: staged.userId,
        botId: staged.botId,
        scope: staged.scope,
        documentPath: staged.documentPath,
        authorBotId: staged.authorBotId,
        kind: staged.kind,
        tier: staged.tier,
        shortId: staged.shortId,
        topic: staged.topic,
        content: staged.content,
        savedDate: staged.savedDate,
        expiresAt: staged.expiresAt,
        endsWhen: staged.endsWhen,
        importance: staged.importance,
        hitCount: 0,
        lastUsedAt: null,
        sourceRunId: staged.sourceRunId,
        sourceThreadId: staged.sourceThreadId,
        createdAt: staged.createdAt,
      },
    });
    const realRecord = toEntryRecord(created);
    tempToRealId.set(staged.id, realRecord.id);
    recordById.set(realRecord.id, realRecord);
    createdRecords.push(realRecord);
    const idx = workingEntries.findIndex((entry) => entry.id === staged.id);
    if (idx >= 0) workingEntries[idx] = realRecord;
  }
  await shortIds.persist();

  const replacedRecords: Array<{ previous: MemoryEntryRecord; current: MemoryEntryRecord }> = [];
  for (const { previous, current } of stagedReplaces) {
    const realNewId = tempToRealId.get(current.id) ?? current.id;
    const realCurrent = recordById.get(realNewId) ?? {
      ...current,
      id: realNewId,
    };
    const realPrevId = previous.id.startsWith("__staged_")
      ? tempToRealId.get(previous.id)
      : previous.id;
    if (!realPrevId) continue;

    await tx.memoryEntry.update({
      where: { id: realPrevId },
      data: { tier: "archived", supersededById: realNewId },
    });
    const realPrevious = recordById.get(realPrevId) ?? previous;
    realPrevious.id = realPrevId;
    realPrevious.tier = "archived";
    realPrevious.supersededById = realNewId;
    replacedRecords.push({ previous: realPrevious, current: realCurrent });
  }

  const activeEntries = workingEntries.filter((entry) => entry.supersededById === null);
  const expired = findExpiredEntries(activeEntries, endedBefore);
  if (expired.length > 0) {
    await tx.memoryEntry.updateMany({
      where: { id: { in: expired.map((entry) => entry.id) } },
      data: { tier: "archived" },
    });
    for (const entry of expired) {
      entry.tier = "archived";
      dirtyPaths.add(entry.documentPath);
      dirtyPaths.add(MEMORY_ARCHIVE_PATH);
    }
  }

  const demotedRecords: MemoryEntryRecord[] = [];
  if (options.scope === "bot") {
    const logPartition = partitionBotLogEntries(activeEntries, {
      now,
      maxBytes: maxL2Bytes,
      maxCount: maxL2Count,
    });
    if (logPartition.demoted.length > 0) {
      await tx.memoryEntry.updateMany({
        where: { id: { in: logPartition.demoted.map((entry) => entry.id) } },
        data: { tier: "cold" },
      });
      for (const entry of logPartition.demoted) {
        entry.tier = "cold";
        demotedRecords.push(entry);
        dirtyPaths.add(MEMORY_LOG_PATH);
        dirtyPaths.add(MEMORY_ARCHIVE_PATH);
      }
    }
    if (logPartition.promoted.length > 0) {
      await tx.memoryEntry.updateMany({
        where: { id: { in: logPartition.promoted.map((entry) => entry.id) } },
        data: { tier: "hot" },
      });
      for (const entry of logPartition.promoted) {
        entry.tier = "hot";
        dirtyPaths.add(MEMORY_LOG_PATH);
        dirtyPaths.add(MEMORY_ARCHIVE_PATH);
      }
    }
  }

  for (const docPath of dirtyNonDerivedPaths) {
    const l1Overflow = selectL1OverflowDemotions(activeEntries, {
      documentPath: docPath,
      maxBytes: maxL1Bytes,
      prevBytes: prevBytesByPath.get(docPath) ?? 0,
      heading: headingByPath.get(docPath) ?? null,
    });
    if (l1Overflow.demoted.length > 0) {
      await tx.memoryEntry.updateMany({
        where: { id: { in: l1Overflow.demoted.map((entry) => entry.id) } },
        data: { tier: "cold" },
      });
      for (const entry of l1Overflow.demoted) {
        entry.tier = "cold";
        demotedRecords.push(entry);
        dirtyPaths.add(docPath);
        dirtyPaths.add(MEMORY_ARCHIVE_PATH);
      }
    }
  }

  if (dirtyPaths.size > 0) {
    await projectDocumentsInTx(tx, {
      spaceId: options.spaceId,
      userId: options.userId,
      scope: options.scope,
      botId: targetBotId,
      paths: dirtyPaths,
      entries: activeEntries,
      existingDocs,
      writeTime: now,
      sourceRunId: options.sourceRunId,
      sourceThreadId: options.sourceThreadId,
    });
  }

  const addedSeenEntryIds = [
    ...createdRecords.filter((entry) => entry.supersededById === null).map((entry) => entry.id),
    ...promotedExistingIds,
  ];

  const stillActiveIds = new Set(
    activeEntries.filter((entry) => entry.supersededById === null).map((entry) => entry.id),
  );
  const alreadySaved = [
    ...new Set(
      alreadySavedEntries
        .filter((entry) => stillActiveIds.has(tempToRealId.get(entry.id) ?? entry.id))
        .map((entry) => entry.content),
    ),
  ];

  return {
    ok: true,
    created: createdRecords,
    replaced: replacedRecords,
    removed: stagedRemovals,
    demoted: demotedRecords,
    archived: expired,
    addedSeenEntryIds,
    ...(alreadySaved.length > 0 ? { alreadySaved } : {}),
  };
}
