import { MEMORY_ARCHIVE_PATH, MEMORY_INDEX_PATH } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryEntryStore } from "../entries/memory-entry-store.js";
import { MarkdownMemoryStore } from "../index.js";
import { DREAM_PROMPT_VERSION } from "./memory-dream-constants.js";
import {
  commitMemoryDreamRun,
  dreamRevisionKey,
  recordFailedOrRejectedDreamRun,
  revertMemoryDreamRun,
  runExpiryOnlyMaintenance,
} from "./memory-dream-store.js";
import type { DreamRevisions, DreamScope } from "./types.js";

async function loadExpectedRevisions(
  prisma: PrismaClient,
  spaceId: string,
  scope: DreamScope,
  botId: string | null,
): Promise<DreamRevisions> {
  const docs = await prisma.memoryDocument.findMany({
    where: { spaceId, scope, botId: scope === "bot" ? botId : null },
  });
  const revisions: DreamRevisions = {};
  for (const doc of docs) {
    revisions[dreamRevisionKey(scope, doc.path)] = doc.revision;
  }
  return revisions;
}

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("MemoryDreamStore (PostgreSQL + RLS + encryption + rollback)", () => {
  const spaceId = "memory-dream-pg-space";
  const userId = "memory-dream-pg-user";
  const botId = "memory-dream-pg-bot";
  let prisma: PrismaClient;
  let entryStore: MemoryEntryStore;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    entryStore = new MemoryEntryStore(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    await asSystem(prisma).organization.create({
      data: {
        id: spaceId,
        name: "Memory Dream Test Org",
        slug: spaceId,
        createdAt: new Date(),
        spaces: {
          create: {
            id: spaceId,
            name: "Memory Dream Test Space",
            bots: {
              create: {
                id: botId,
                userId,
                name: "Dream Test Bot",
                color: "ink",
              },
            },
          },
        },
      },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    try {
      await asSystem(prisma).organization.deleteMany({ where: { id: spaceId } });
    } finally {
      await close();
    }
  });

  it("commits Bot Pass with overflow pre-images, consumes sharedSignals in Shared Pass, enforces optimistic lock, inherits 1-to-1 supersede expiry, reverts without cascade wipeout, and prunes 30d snapshots", async () => {
    await runAsTenant({ spaceId, userId }, async () => {
      // Seed Bot entries + ScratchpadItem + Shared entry
      const seedBot = await entryStore.applyOperations({
        spaceId,
        userId,
        botId,
        scope: "bot",
        operations: [
          {
            action: "add",
            topic: "Alpha",
            importance: "low",
            content: "First bot note that will overflow L1 when another entry is added.",
          },
          {
            action: "add",
            topic: "OldTopic",
            importance: "critical",
            content: "Always use ISO-8601 dates for contracts.",
          },
          {
            action: "add",
            topic: "Deadlines",
            importance: "normal",
            content: "Contract #C-900 renewal pending.",
            until: "2027-02-01",
          },
        ],
        today: "2026-12-01",
        now: new Date("2026-12-01T10:00:00Z"),
        maxL1Bytes: 260,
      });
      expect(seedBot.ok).toBe(true);

      const seedShared = await entryStore.applyOperations({
        spaceId,
        userId,
        botId,
        scope: "user",
        operations: [
          {
            action: "add",
            topic: "Launch",
            content: "Beta launch target is December 20.",
            until: "when beta launches",
          },
        ],
        today: "2026-12-01",
        now: new Date("2026-12-01T10:00:00Z"),
      });
      expect(seedShared.ok).toBe(true);

      const scratchpad = await prisma.scratchpadItem.create({
        data: {
          spaceId,
          botId,
          userId,
          title: "Confirm contract C-900",
          status: "open",
          notes: "Initial note",
        },
      });

      const botDocBefore = await prisma.memoryDocument.findFirstOrThrow({
        where: { spaceId, scope: "bot", botId, path: MEMORY_INDEX_PATH },
      });

      // Stale expectedRevisions must abort with conflict without mutating or creating a run
      const conflictRes = await commitMemoryDreamRun(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId,
        triggerReason: "nightly",
        promptVersion: DREAM_PROMPT_VERSION,
        expectedRevisions: {
          [dreamRevisionKey("bot", MEMORY_INDEX_PATH)]: botDocBefore.revision + 99,
        },
        plan: {
          operations: [{ op: "add", topic: "New", content: "Should not commit." }],
          sharedSignals: [],
        },
        today: "2026-12-02",
        now: new Date("2026-12-02T03:00:00Z"),
      });
      expect(conflictRes).toEqual({ outcome: "conflict" });

      // Bot Pass commit: add (forces L1 overflow of b1), retopic b2 (encrypted topic), resolve scratchpad, emit sharedSignal
      const botCommit = await commitMemoryDreamRun(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId,
        cursorFromSeq: -1,
        cursorToSeq: 25,
        triggerReason: "nightly",
        promptVersion: DREAM_PROMPT_VERSION,
        expectedRevisions: {
          [dreamRevisionKey("bot", MEMORY_INDEX_PATH)]: botDocBefore.revision,
        },
        plan: {
          operations: [
            {
              op: "add",
              topic: "Preferences",
              importance: "normal",
              content: "User prefers concise status updates with exact numbers.",
            },
            { op: "retopic", shortIds: ["b2"], topic: "Core Rules" },
            { op: "resolve_scratchpad", id: scratchpad.id, status: "done", note: "Confirmed" },
          ],
          sharedSignals: [
            {
              targetShortId: "s1",
              kind: "resolved",
              evidence: "User confirmed beta launched on Dec 2.",
              observedDate: "2026-12-02",
            },
          ],
        },
        today: "2026-12-02",
        now: new Date("2026-12-02T03:00:00Z"),
        maxL1Bytes: 260,
      });

      expect(botCommit.outcome).toBe("applied");
      if (botCommit.outcome !== "applied") return;
      expect(botCommit.stats.added).toBe(1);
      expect(botCommit.stats.retopicked).toBe(1);
      expect(botCommit.stats.scratchpadResolved).toBe(1);
      expect(botCommit.stats.signalsEmitted).toBe(1);
      expect(botCommit.stats.demoted).toBeGreaterThanOrEqual(1);

      // Overflow-demoted b1 AND retopicked b2 must both be in snapshot.previousEntries
      const prevShortIds = botCommit.snapshot?.previousEntries.map((e) => e.shortId) ?? [];
      expect(prevShortIds).toContain("b1");
      expect(prevShortIds).toContain("b2");

      // Verify raw ciphertext at rest on MemoryDreamRun
      const sealedRun = await asSystem(prisma).$queryRaw<
        Array<{ snapshot: string | null; sharedSignals: string | null }>
      >`SELECT snapshot, "sharedSignals" FROM memory_dream_runs WHERE id = ${botCommit.runId}`;
      expect(sealedRun[0]?.snapshot).toMatch(/^rkz1:/);
      expect(sealedRun[0]?.sharedSignals).toMatch(/^rkz1:/);

      // Shared Pass consumes Bot Pass sharedSignals atomically
      const sharedCommit = await commitMemoryDreamRun(prisma, {
        spaceId,
        userId,
        scope: "user",
        botId: null,
        triggerReason: "nightly",
        promptVersion: DREAM_PROMPT_VERSION,
        expectedRevisions: await loadExpectedRevisions(prisma, spaceId, "user", null),
        consumedSignalRunIds: [botCommit.runId],
        consumedSignalCountsByRunId: { [botCommit.runId]: 2 },
        plan: {
          operations: [{ op: "archive", shortId: "s1", reason: "Beta launched" }],
          sharedSignals: [],
        },
        today: "2026-12-02",
        now: new Date("2026-12-02T03:10:00Z"),
      });
      expect(sharedCommit.outcome).toBe("applied");
      if (sharedCommit.outcome === "applied") {
        expect(sharedCommit.stats.signalsConsumed).toBe(2);
      }

      const consumedBotRun = await prisma.memoryDreamRun.findUniqueOrThrow({
        where: { id: botCommit.runId },
      });
      expect(consumedBotRun.sharedSignalsConsumedAt).not.toBeNull();

      // Revert Bot Pass: b1/b2/scratchpad restored, created b4 deleted, sharedSignalsConsumedAt untouched
      const revertBot = await revertMemoryDreamRun(prisma, {
        spaceId,
        userId,
        runId: botCommit.runId,
        now: new Date("2026-12-02T04:00:00Z"),
      });
      expect(revertBot.outcome).toBe("reverted");
      if (revertBot.outcome === "reverted") {
        expect(revertBot.skippedConflicts).toEqual([]);
        expect(revertBot.deletedEntryIds).toHaveLength(1);
        expect(revertBot.restoredScratchpadIds).toEqual([scratchpad.id]);
      }

      const restoredB2 = await prisma.memoryEntry.findFirstOrThrow({
        where: { spaceId, botId, shortId: "b2" },
      });
      expect(restoredB2.topic).toBe("OldTopic");

      const revertedRunRow = await prisma.memoryDreamRun.findUniqueOrThrow({
        where: { id: botCommit.runId },
      });
      expect(revertedRunRow.status).toBe("reverted");
      expect(revertedRunRow.cursorToSeq).toBe(25);
      expect(revertedRunRow.sharedSignalsConsumedAt).not.toBeNull();

      // 1-to-1 supersede inherits expiresAt when until is omitted, then revert does NOT cascade-delete old entry
      const supersedeCommit = await commitMemoryDreamRun(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId,
        cursorFromSeq: 25,
        cursorToSeq: 30,
        triggerReason: "nightly",
        promptVersion: DREAM_PROMPT_VERSION,
        expectedRevisions: await loadExpectedRevisions(prisma, spaceId, "bot", botId),
        plan: {
          operations: [
            {
              op: "supersede",
              targetShortIds: ["b3"],
              content: "Contract #C-900 renewal approved for 12 months.",
            },
          ],
          sharedSignals: [],
        },
        today: "2026-12-03",
        now: new Date("2026-12-03T03:00:00Z"),
      });
      expect(supersedeCommit.outcome).toBe("applied");
      if (supersedeCommit.outcome !== "applied") return;

      const replacementId = supersedeCommit.snapshot!.createdEntryIds[0]!;
      const replacementRow = await prisma.memoryEntry.findUniqueOrThrow({
        where: { id: replacementId },
      });
      expect(replacementRow.expiresAt).toBe("2027-02-01");

      // Revert supersedeCommit cleanly -> b3 MUST survive (no ON DELETE CASCADE wipeout!)
      const revertSupersede = await revertMemoryDreamRun(prisma, {
        spaceId,
        userId,
        runId: supersedeCommit.runId,
      });
      expect(revertSupersede.outcome).toBe("reverted");
      const survivingB3 = await prisma.memoryEntry.findFirst({
        where: { spaceId, botId, shortId: "b3" },
      });
      expect(survivingB3).not.toBeNull();
      expect(survivingB3?.supersededById).toBeNull();
      expect(survivingB3?.tier).toBe("hot");

      // Post-dream manual edit conflict protection
      const secondSupersede = await commitMemoryDreamRun(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId,
        cursorFromSeq: 30,
        cursorToSeq: 35,
        triggerReason: "nightly",
        promptVersion: DREAM_PROMPT_VERSION,
        expectedRevisions: await loadExpectedRevisions(prisma, spaceId, "bot", botId),
        plan: {
          operations: [
            {
              op: "supersede",
              targetShortIds: ["b3"],
              content: "Contract #C-901 updated.",
              clearUntil: true,
            },
          ],
          sharedSignals: [],
        },
        today: "2026-12-04",
        now: new Date("2026-12-04T03:00:00Z"),
      });
      expect(secondSupersede.outcome).toBe("applied");
      if (secondSupersede.outcome !== "applied") return;

      const newCreatedId = secondSupersede.snapshot!.createdEntryIds[0]!;
      const createdAfterClear = await prisma.memoryEntry.findUniqueOrThrow({
        where: { id: newCreatedId },
      });
      expect(createdAfterClear.expiresAt).toBeNull();

      // Simulate daytime manual edit strictly after committedAt
      await prisma.memoryEntry.update({
        where: { id: newCreatedId },
        data: {
          content: "Contract #C-901 updated manually by user.",
          updatedAt: new Date(Date.now() + 5_000),
        },
      });

      const conflictRevert = await revertMemoryDreamRun(prisma, {
        spaceId,
        userId,
        runId: secondSupersede.runId,
      });
      expect(conflictRevert.outcome).toBe("reverted");
      if (conflictRevert.outcome === "reverted") {
        expect(conflictRevert.skippedConflicts).toContain(newCreatedId);
        expect(conflictRevert.deletedEntryIds).toEqual([]);
      }
      const keptEdited = await prisma.memoryEntry.findUnique({ where: { id: newCreatedId } });
      expect(keptEdited?.content).toBe("Contract #C-901 updated manually by user.");

      // recordFailedOrRejectedDreamRun leaves cursorToSeq null
      const rejectedRun = await recordFailedOrRejectedDreamRun(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId,
        status: "rejected",
        triggerReason: "nightly",
        rejectReason: "bulk_destructive_limit",
        promptVersion: DREAM_PROMPT_VERSION,
        now: new Date("2026-12-05T03:00:00Z"),
      });
      const rejectedRow = await prisma.memoryDreamRun.findUniqueOrThrow({
        where: { id: rejectedRun.runId },
      });
      expect(rejectedRow.cursorToSeq).toBeNull();
      expect(rejectedRow.rejectReason).toBe("bulk_destructive_limit");

      // 30-day snapshot pruning: create a 35-day-old applied run, then commit a new run today
      const oldRun = await commitMemoryDreamRun(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId,
        cursorFromSeq: 35,
        cursorToSeq: 36,
        triggerReason: "nightly",
        promptVersion: DREAM_PROMPT_VERSION,
        expectedRevisions: await loadExpectedRevisions(prisma, spaceId, "bot", botId),
        plan: {
          operations: [{ op: "add", topic: "Old", content: "Old fact from 35 days ago." }],
          sharedSignals: [],
        },
        today: "2026-11-01",
        now: new Date("2026-11-01T03:00:00Z"),
      });
      expect(oldRun.outcome).toBe("applied");
      if (oldRun.outcome !== "applied") return;
      // Backdate `createdAt` explicitly since `commitMemoryDreamRun` clamps `createdAt >= maxTouchedUpdatedAtMs`.
      await prisma.memoryDreamRun.update({
        where: { id: oldRun.runId },
        data: { createdAt: new Date("2026-11-01T03:00:00Z") },
      });

      const pruneTrigger = await commitMemoryDreamRun(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId,
        cursorFromSeq: 36,
        cursorToSeq: 37,
        triggerReason: "nightly",
        promptVersion: DREAM_PROMPT_VERSION,
        expectedRevisions: await loadExpectedRevisions(prisma, spaceId, "bot", botId),
        plan: { operations: [], sharedSignals: [] },
        today: "2026-12-06",
        now: new Date("2026-12-06T03:00:00Z"),
      });
      expect(pruneTrigger.outcome).toBe("noop");

      const prunedOldRow = await prisma.memoryDreamRun.findUniqueOrThrow({
        where: { id: oldRun.runId },
      });
      expect(prunedOldRow.snapshot).toBeNull();
      expect(prunedOldRow.cursorToSeq).toBe(36);

      // Zero-token expiry-only maintenance
      await entryStore.applyOperations({
        spaceId,
        userId,
        botId,
        scope: "bot",
        operations: [
          {
            action: "add",
            topic: "Temp",
            content: "Temporary promo code valid until Dec 5.",
            until: "2026-12-05",
          },
        ],
        today: "2026-12-01",
      });
      const expiryResult = await runExpiryOnlyMaintenance(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId,
        endedBefore: "2026-12-06",
        now: new Date("2026-12-06T12:00:00Z"),
      });
      expect(expiryResult.archivedCount).toBe(1);
      const archiveDoc = await prisma.memoryDocument.findFirst({
        where: { spaceId, scope: "bot", botId, path: MEMORY_ARCHIVE_PATH },
      });
      expect(archiveDoc?.content).toContain("Temporary promo code valid until Dec 5.");
    });
  });

  it("handles promote from ARCHIVE.md, revert ensureSynced, N-to-1 conflict protection, scratchpad conflict, critical L1 abort, and excludes created overflow from previousEntries", async () => {
    const bot2Id = "memory-dream-pg-bot-2";
    await asSystem(prisma).bot.create({
      data: { id: bot2Id, spaceId, userId, name: "Dream Regression Bot", color: "ink" },
    });

    await runAsTenant({ spaceId, userId }, async () => {
      const mdStore = new MarkdownMemoryStore(prisma);
      const mdContext = {
        spaceId,
        userId,
        operationId: "dream-pg-op",
        traceId: "dream-pg-trace",
        signal: new AbortController().signal,
      };

      // Seed ARCHIVE.md directly (syncs as documentPath: "ARCHIVE.md", tier: "cold") and promote it (Finding 3)
      await mdStore.commit(
        {
          scope: "bot",
          botId: bot2Id,
          path: MEMORY_ARCHIVE_PATH,
          content: "Manual cold archive note.",
        },
        mdContext,
      );
      await mdStore.commit(
        {
          scope: "bot",
          botId: bot2Id,
          path: MEMORY_INDEX_PATH,
          content: "## Core\nInitial rule one.\nInitial rule two.",
        },
        mdContext,
      );
      await entryStore.ensureSynced("bot", bot2Id, { spaceId });

      const archiveEntry = await prisma.memoryEntry.findFirstOrThrow({
        where: { spaceId, botId: bot2Id, documentPath: MEMORY_ARCHIVE_PATH },
      });

      const promoteCommit = await commitMemoryDreamRun(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId: bot2Id,
        triggerReason: "nightly",
        promptVersion: DREAM_PROMPT_VERSION,
        expectedRevisions: await loadExpectedRevisions(prisma, spaceId, "bot", bot2Id),
        plan: { operations: [{ op: "promote", shortId: archiveEntry.shortId }], sharedSignals: [] },
        today: "2026-12-05",
      });
      expect(promoteCommit.outcome).toBe("applied");

      const promotedRow = await prisma.memoryEntry.findUniqueOrThrow({
        where: { id: archiveEntry.id },
      });
      expect(promotedRow.tier).toBe("hot");
      expect(promotedRow.documentPath).toBe(MEMORY_INDEX_PATH);
      const indexAfterPromote = await prisma.memoryDocument.findFirstOrThrow({
        where: { spaceId, botId: bot2Id, path: MEMORY_INDEX_PATH },
      });
      expect(indexAfterPromote.content).toContain("Manual cold archive note.");

      // Finding 1: manual Markdown edit after dream is synced and NOT overwritten by revert
      await mdStore.commit(
        {
          scope: "bot",
          botId: bot2Id,
          path: MEMORY_INDEX_PATH,
          content: `${indexAfterPromote.content.replace("Manual cold archive note.", "Manual user edit preserved.")}`,
        },
        mdContext,
      );
      if (promoteCommit.outcome !== "applied") return;
      const revertAfterMdEdit = await revertMemoryDreamRun(prisma, {
        spaceId,
        userId,
        runId: promoteCommit.runId,
      });
      expect(revertAfterMdEdit.outcome).toBe("reverted");
      if (revertAfterMdEdit.outcome === "reverted") {
        expect(revertAfterMdEdit.skippedConflicts).toContain(archiveEntry.id);
      }
      const indexAfterRevert = await prisma.memoryDocument.findFirstOrThrow({
        where: { spaceId, botId: bot2Id, path: MEMORY_INDEX_PATH },
      });
      expect(indexAfterRevert.content).toContain("Manual user edit preserved.");

      // Finding 7: N-to-1 supersede where one previous entry is edited post-dream protects BOTH created and sibling previous
      const activeTwo = await prisma.memoryEntry.findMany({
        where: { spaceId, botId: bot2Id, supersededById: null, tier: "hot" },
        orderBy: [{ createdAt: "asc" }],
      });
      const firstTwo = activeTwo.filter((e) => e.content.startsWith("Initial rule"));
      expect(firstTwo).toHaveLength(2);
      const nToOne = await commitMemoryDreamRun(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId: bot2Id,
        triggerReason: "nightly",
        promptVersion: DREAM_PROMPT_VERSION,
        expectedRevisions: await loadExpectedRevisions(prisma, spaceId, "bot", bot2Id),
        plan: {
          operations: [
            {
              op: "supersede",
              targetShortIds: firstTwo.map((e) => e.shortId),
              content: "Merged rule one and two.",
            },
          ],
          sharedSignals: [],
        },
        today: "2026-12-05",
      });
      expect(nToOne.outcome).toBe("applied");
      if (nToOne.outcome !== "applied") return;

      await prisma.memoryEntry.update({
        where: { id: firstTwo[1]!.id },
        data: { content: "Edited second rule post-dream." },
      });
      const nToOneRevert = await revertMemoryDreamRun(prisma, {
        spaceId,
        userId,
        runId: nToOne.runId,
      });
      expect(nToOneRevert.outcome).toBe("reverted");
      if (nToOneRevert.outcome === "reverted") {
        expect(nToOneRevert.restoredEntryIds).not.toContain(firstTwo[0]!.id);
        expect(nToOneRevert.deletedEntryIds).toEqual([]);
      }

      // Finding 13: resolve_scratchpad conflict aborts cleanly when already resolved
      const sp = await prisma.scratchpadItem.create({
        data: { spaceId, botId: bot2Id, userId, title: "Task", status: "done", notes: "" },
      });
      const spConflict = await commitMemoryDreamRun(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId: bot2Id,
        triggerReason: "nightly",
        promptVersion: DREAM_PROMPT_VERSION,
        expectedRevisions: await loadExpectedRevisions(prisma, spaceId, "bot", bot2Id),
        plan: {
          operations: [{ op: "resolve_scratchpad", id: sp.id, status: "parked" }],
          sharedSignals: [],
        },
        today: "2026-12-05",
      });
      expect(spConflict).toEqual({ outcome: "conflict" });

      // Finding 21: critical entries exceeding maxL1Bytes reject atomically without writing
      const critReject = await commitMemoryDreamRun(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId: bot2Id,
        triggerReason: "nightly",
        promptVersion: DREAM_PROMPT_VERSION,
        expectedRevisions: await loadExpectedRevisions(prisma, spaceId, "bot", bot2Id),
        plan: {
          operations: [
            {
              op: "add",
              importance: "critical",
              content: `Critical rule exceeding L1 cap: ${"X".repeat(160)}.`,
            },
          ],
          sharedSignals: [],
        },
        today: "2026-12-05",
        maxL1Bytes: 20,
      });
      expect(critReject).toEqual({
        outcome: "rejected",
        rejectReason: "critical_l1_budget_exceeded",
      });

      // Finding 14: newly created entry overflow-demoted in the same commit is NOT in snapshot.previousEntries
      const overflowNew = await commitMemoryDreamRun(prisma, {
        spaceId,
        userId,
        scope: "bot",
        botId: bot2Id,
        triggerReason: "nightly",
        promptVersion: DREAM_PROMPT_VERSION,
        expectedRevisions: await loadExpectedRevisions(prisma, spaceId, "bot", bot2Id),
        plan: {
          operations: [
            {
              op: "add",
              importance: "low",
              content: "Low importance new fact that overflows immediately into cold storage.",
            },
          ],
          sharedSignals: [],
        },
        today: "2026-12-05",
        maxL1Bytes: 260,
      });
      expect(overflowNew.outcome).toBe("applied");
      if (overflowNew.outcome === "applied") {
        const createdId = overflowNew.snapshot!.createdEntryIds[0]!;
        expect(overflowNew.snapshot!.previousEntries.some((entry) => entry.id === createdId)).toBe(
          false,
        );
      }
    });
  });
});
