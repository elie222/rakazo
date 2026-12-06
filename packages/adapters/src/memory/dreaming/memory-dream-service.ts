import { memoryDreamJob } from "@rakazo/adapter-kit";
import { ACTIVE_RUN_STATUSES, validTimezoneOrUtc, wallClock } from "@rakazo/core";
import { botMemoryMaxBytes } from "@rakazo/core/node/bot-memory-limit";
import type { PrismaClient } from "@rakazo/db";
import {
  JsonColumnMismatchError,
  loadSpaceContentKeys,
  memberHasModelAccess,
  readJsonColumn,
  reportJsonColumnOnce,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { DreamGateDecision, DreamPendingSharedSignal } from "@rakazo/memory";
import {
  buildBotDreamPrompt,
  buildSharedDreamPrompt,
  computeColdStartCutoff,
  DREAM_MAX_MESSAGES_PER_RUN,
  DreamSharedSignalsSchema,
  dehydrateDreamTranscript,
  evaluateBotDreamGate,
  evaluateSharedDreamGate,
  MemoryEntryStore,
  sieveDreamingCandidates,
} from "@rakazo/memory";
import { modelCreditBillingEnabled } from "../../runs/turn/run-model.js";
import { latestEndedDate } from "../memory-expiry.js";
import type {
  DreamThreadMessageRow,
  MemoryDreamRunResult,
  MemoryDreamServiceDeps,
  RunBotMemoryDreamInput,
  RunMemoryDreamingInput,
  RunSharedMemoryDreamInput,
} from "./memory-dream-runner.js";
import {
  buildExpectedLocks,
  effectiveTriggerReason,
  executeDreamModelAndCommit,
  handleExpiryOnly,
  isWaitingMessage,
  loadLastEffectiveRun,
  measureL1Bytes,
  runWithLeaseLock,
  selectPromptEntries,
  selectReadOnlySharedEntries,
  toMemoryEntryRecord,
} from "./memory-dream-runner.js";

export type {
  DreamTokenUsage,
  MemoryDreamRunResult,
  MemoryDreamServiceDeps,
  RunBotMemoryDreamInput,
  RunMemoryDreamingInput,
  RunSharedMemoryDreamInput,
} from "./memory-dream-runner.js";

const DREAM_RECENT_RUN_LOOKBACK = 20;
const DREAM_MAX_PENDING_SIGNAL_RUNS = 50;

async function resolveColdStartEmptyAnchorSeq(
  prisma: PrismaClient,
  threadId: string,
  botId: string,
  firstWaitingSeqInWindow: number | undefined,
): Promise<number | null> {
  const recent = await prisma.message.findMany({
    where: {
      threadId,
      ...(firstWaitingSeqInWindow !== undefined ? { seq: { lt: firstWaitingSeqInWindow } } : {}),
    },
    orderBy: { seq: "desc" },
    take: 20,
    select: {
      id: true,
      seq: true,
      role: true,
      blocks: true,
      createdAt: true,
      steeringMessages: { where: { botId, runId: null }, select: { id: true } },
      sourceRuns: { where: { status: { in: [...ACTIVE_RUN_STATUSES] } }, select: { id: true } },
    },
  });
  if (recent.length === 0) return null;
  const orderedAsc = [...recent].sort((left, right) => left.seq - right.seq);
  const firstWaitingIdx = orderedAsc.findIndex(isWaitingMessage);
  if (firstWaitingIdx === 0) return null;
  const nonWaiting = firstWaitingIdx > 0 ? orderedAsc.slice(0, firstWaitingIdx) : orderedAsc;
  return nonWaiting.length > 0 ? nonWaiting[nonWaiting.length - 1]!.seq : null;
}

/**
 * Executes a single Bot Pass (`scope = "bot"`): scans incremental `bot.thread` messages,
 * plans bot-scoped memory & scratchpad consolidations plus optional `sharedSignals`,
 * commits atomically with optimistic document locks, and chains `memory.dream(scope="user")`
 * when `sharedSignals` were emitted.
 */
export async function runBotMemoryDream(
  deps: MemoryDreamServiceDeps,
  input: RunBotMemoryDreamInput,
): Promise<MemoryDreamRunResult> {
  return runWithLeaseLock(deps.prisma, `memory-dream:bot:${input.botId}`, async (lease) => {
    const preflight = await runAsSystem("load bot for memory dreaming", async () => {
      const bot = await deps.prisma.bot.findFirst({
        where: { id: input.botId, spaceId: input.spaceId },
        select: {
          id: true,
          spaceId: true,
          userId: true,
          archivedAt: true,
          memoryReview: true,
          disabledBuiltinTools: true,
          thread: { select: { id: true } },
          space: { select: { deletingAt: true, pausedAt: true } },
        },
      });
      if (!bot) return { ok: false, skipReason: "bot_not_found" } as const;
      if (bot.archivedAt !== null) return { ok: false, skipReason: "bot_archived" } as const;
      if (bot.space.deletingAt !== null || bot.space.pausedAt !== null) {
        return { ok: false, skipReason: "space_unavailable" } as const;
      }
      if (!bot.memoryReview && !input.force) {
        return { ok: false, skipReason: "memory_review_disabled" } as const;
      }
      if (bot.disabledBuiltinTools.includes("remember")) {
        return { ok: false, skipReason: "remember_tool_disabled" } as const;
      }
      if (!bot.thread) return { ok: false, skipReason: "missing_thread" } as const;

      const [membership, user, billingEnabled] = await Promise.all([
        deps.prisma.spaceMember.findUnique({
          where: { spaceId_userId: { spaceId: bot.spaceId, userId: bot.userId } },
          select: { id: true },
        }),
        deps.prisma.user.findUnique({
          where: { id: bot.userId },
          select: { timezone: true },
        }),
        modelCreditBillingEnabled({ prisma: deps.prisma, billingEnabled: deps.billingEnabled }),
      ]);
      if (!membership) return { ok: false, skipReason: "owner_not_in_space" } as const;
      const hasModelAccess = billingEnabled
        ? await memberHasModelAccess(deps.prisma, { spaceId: bot.spaceId, userId: bot.userId })
        : true;
      if (!hasModelAccess) return { ok: false, skipReason: "no_model_access" } as const;

      return {
        ok: true,
        bot,
        threadId: bot.thread.id,
        timezone: user?.timezone ?? null,
        hasModelAccess,
      } as const;
    });

    if (!preflight.ok) {
      return { outcome: "skipped", reason: preflight.skipReason };
    }

    const { bot, threadId, timezone, hasModelAccess } = preflight;
    const now = input.now ?? deps.now?.() ?? new Date();
    const zone = validTimezoneOrUtc(timezone ?? "UTC");
    const today = wallClock(now, zone).slice(0, 10);
    const endedBefore = latestEndedDate(now);

    return runAsTenant({ spaceId: bot.spaceId, userId: bot.userId }, async () => {
      const entryStore = new MemoryEntryStore(deps.prisma);
      await loadSpaceContentKeys(deps.prisma, bot.spaceId);
      await entryStore.ensureSynced("bot", bot.id, { spaceId: bot.spaceId });
      await entryStore.ensureSynced("user", null, { spaceId: bot.spaceId });

      const [botDocs, botEntryRows, sharedEntryRows, scratchpadItems, recentRuns] =
        await Promise.all([
          deps.prisma.memoryDocument.findMany({
            where: { spaceId: bot.spaceId, scope: "bot", botId: bot.id },
            orderBy: [{ updatedAt: "desc" }, { path: "asc" }],
          }),
          deps.prisma.memoryEntry.findMany({
            where: { spaceId: bot.spaceId, scope: "bot", botId: bot.id, supersededById: null },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          }),
          deps.prisma.memoryEntry.findMany({
            where: { spaceId: bot.spaceId, scope: "user", botId: null, supersededById: null },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          }),
          deps.prisma.scratchpadItem.findMany({
            where: { spaceId: bot.spaceId, botId: bot.id, status: "open" },
            select: { id: true, title: true, status: true, notes: true, updatedAt: true },
            orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          }),
          deps.prisma.memoryDreamRun.findMany({
            where: { spaceId: bot.spaceId, scope: "bot", botId: bot.id },
            select: { id: true, status: true, createdAt: true, cursorToSeq: true },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: DREAM_RECENT_RUN_LOOKBACK,
          }),
        ]);

      const lastEffectiveRun = await loadLastEffectiveRun(deps.prisma, recentRuns, {
        spaceId: bot.spaceId,
        scope: "bot",
        botId: bot.id,
      });
      const isColdStart = lastEffectiveRun?.cursorToSeq == null;
      const previousCursorToSeq = lastEffectiveRun?.cursorToSeq ?? null;
      const cursorFromSeq = previousCursorToSeq ?? -1;

      const rawMessages: DreamThreadMessageRow[] = isColdStart
        ? (
            await deps.prisma.message.findMany({
              where: {
                threadId,
                createdAt: { gte: computeColdStartCutoff(now) },
              },
              orderBy: { seq: "desc" },
              take: DREAM_MAX_MESSAGES_PER_RUN,
              select: {
                id: true,
                seq: true,
                role: true,
                blocks: true,
                createdAt: true,
                steeringMessages: { where: { botId: bot.id, runId: null }, select: { id: true } },
                sourceRuns: {
                  where: { status: { in: [...ACTIVE_RUN_STATUSES] } },
                  select: { id: true },
                },
              },
            })
          ).reverse()
        : await deps.prisma.message.findMany({
            where: {
              threadId,
              seq: { gt: cursorFromSeq },
            },
            orderBy: { seq: "asc" },
            take: DREAM_MAX_MESSAGES_PER_RUN,
            select: {
              id: true,
              seq: true,
              role: true,
              blocks: true,
              createdAt: true,
              steeringMessages: { where: { botId: bot.id, runId: null }, select: { id: true } },
              sourceRuns: {
                where: { status: { in: [...ACTIVE_RUN_STATUSES] } },
                select: { id: true },
              },
            },
          });

      const firstWaitingIdx = rawMessages.findIndex(isWaitingMessage);
      const nonWaitingMessages =
        firstWaitingIdx >= 0 ? rawMessages.slice(0, firstWaitingIdx) : rawMessages;

      const botEntries = botEntryRows.map(toMemoryEntryRecord);
      const readOnlySharedEntries = selectReadOnlySharedEntries(
        sharedEntryRows.map(toMemoryEntryRecord),
      );
      const { l1UsedBytes, l1Heading } = measureL1Bytes(botEntries, botDocs);
      const maxL1Bytes = botMemoryMaxBytes();
      const candidates = sieveDreamingCandidates(botEntries, {
        now,
        endedBefore,
        maxL1Bytes,
        botHeading: l1Heading,
      });

      let gateDecision: DreamGateDecision | undefined;
      if (!input.force) {
        gateDecision = evaluateBotDreamGate({
          now,
          timezone: zone,
          archived: false,
          memoryReview: bot.memoryReview,
          disabledBuiltinTools: bot.disabledBuiltinTools,
          spacePausedOrDeleted: false,
          hasThread: true,
          hasModelAccess,
          recentRuns,
          lastEffectiveRunAt: lastEffectiveRun?.createdAt ?? null,
          newMessageCount: nonWaitingMessages.length,
          l1UsedBytes,
          l1MaxBytes: maxL1Bytes,
          hasHotspotCandidate: candidates.promoteToHot.length > 0,
          hasEndsWhenCandidate: botEntries.some(
            (entry) => entry.tier !== "archived" && entry.endsWhen !== null,
          ),
          hasExpiredCandidate: candidates.expired.length > 0,
        });
        if (gateDecision.action === "skip") {
          return { outcome: "skipped", reason: gateDecision.skipReason };
        }
        if (gateDecision.action === "expiry_only") {
          return handleExpiryOnly(deps, {
            spaceId: bot.spaceId,
            userId: bot.userId,
            scope: "bot",
            botId: bot.id,
            endedBefore,
            now,
            dryRun: input.dryRun,
          });
        }
      }

      const dehydrated = dehydrateDreamTranscript({
        messages: nonWaitingMessages,
        timezone: zone,
        previousCursorToSeq,
        now,
        isColdStart,
      });
      const cursorToSeq =
        dehydrated.cursorToSeq ??
        (isColdStart
          ? await resolveColdStartEmptyAnchorSeq(
              deps.prisma,
              threadId,
              bot.id,
              firstWaitingIdx >= 0 ? rawMessages[firstWaitingIdx]?.seq : undefined,
            )
          : null);

      const { hotEntries, coldEntries } = selectPromptEntries(botEntries, candidates.promoteToHot);
      const allowedEntryShortIds = new Set(
        [...hotEntries, ...coldEntries].map((entry) => entry.shortId),
      );
      const allowedScratchpadIds = new Set(scratchpadItems.map((item) => item.id));
      const expectedScratchpadUpdatedAt = Object.fromEntries(
        scratchpadItems.map((item) => [item.id, item.updatedAt]),
      );
      const allowedReadOnlySharedShortIds = new Set(
        readOnlySharedEntries.map((entry) => entry.shortId),
      );

      const prompt = buildBotDreamPrompt({
        today,
        hotEntries,
        coldEntries,
        candidates,
        scratchpadItems,
        readOnlySharedEntries,
        transcript: dehydrated.transcript,
        l1UsedBytes,
        l1MaxBytes: maxL1Bytes,
      });

      const { expectedRevisions, expectedSyncedAt } = buildExpectedLocks("bot", botDocs);
      const triggerReason = effectiveTriggerReason(input.triggerReason, gateDecision);

      const result = await executeDreamModelAndCommit(deps, {
        spaceId: bot.spaceId,
        userId: bot.userId,
        scope: "bot",
        botId: bot.id,
        threadId,
        triggerReason,
        today,
        endedBefore,
        now,
        dryRun: input.dryRun === true,
        skipBilling: input.skipBilling === true,
        deferFailureRecord: input.deferFailureRecord === true,
        lease,
        modelOverride: input.model,
        prompt,
        activeEntries: botEntries,
        allowedEntryShortIds,
        allowedScratchpadIds,
        allowedReadOnlySharedShortIds,
        expectedRevisions,
        expectedSyncedAt,
        expectedScratchpadUpdatedAt,
        cursorFromSeq: dehydrated.cursorFromSeq,
        cursorToSeq,
      });

      if (
        (result.outcome === "applied" || result.outcome === "noop") &&
        result.stats.signalsEmitted > 0 &&
        deps.jobs &&
        !input.skipChainShared
      ) {
        await bestEffort(
          "chain shared memory dream job",
          deps.jobs.enqueue(
            memoryDreamJob({
              spaceId: bot.spaceId,
              scope: "user",
              triggerReason,
            }),
          ),
        );
      }

      return result;
    });
  });
}

/**
 * Executes a Space Shared Pass (`scope = "user"`): reads zero raw chat `Message` rows,
 * consolidates shared entries together with unconsumed Bot Pass `sharedSignals`,
 * and marks consumed signals atomically in the commit transaction.
 */
export async function runSharedMemoryDream(
  deps: MemoryDreamServiceDeps,
  input: RunSharedMemoryDreamInput,
): Promise<MemoryDreamRunResult> {
  return runWithLeaseLock(deps.prisma, `memory-dream:shared:${input.spaceId}`, async (lease) => {
    const preflight = await runAsSystem("load space for shared memory dreaming", async () => {
      const space = await deps.prisma.space.findUnique({
        where: { id: input.spaceId },
        select: {
          id: true,
          createdByUserId: true,
          deletingAt: true,
          pausedAt: true,
        },
      });
      if (!space || space.deletingAt !== null || space.pausedAt !== null) {
        return { ok: false, skipReason: "space_unavailable" } as const;
      }

      const enabledBot = await deps.prisma.bot.findFirst({
        where: { spaceId: space.id, archivedAt: null, memoryReview: true },
        select: { id: true },
      });
      const hasEnabledBot = Boolean(enabledBot);
      if (!hasEnabledBot && !input.force) {
        return { ok: false, skipReason: "no_enabled_bot" } as const;
      }

      let ownerMember = space.createdByUserId
        ? await deps.prisma.spaceMember.findUnique({
            where: { spaceId_userId: { spaceId: space.id, userId: space.createdByUserId } },
            select: { userId: true },
          })
        : null;
      if (!ownerMember) {
        ownerMember = await deps.prisma.spaceMember.findFirst({
          where: { spaceId: space.id, role: "owner" },
          select: { userId: true },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        });
      }
      if (!ownerMember) return { ok: false, skipReason: "no_space_owner" } as const;

      const ownerUserId = ownerMember.userId;
      const [ownerUser, billingEnabled] = await Promise.all([
        deps.prisma.user.findUnique({
          where: { id: ownerUserId },
          select: { timezone: true },
        }),
        modelCreditBillingEnabled({ prisma: deps.prisma, billingEnabled: deps.billingEnabled }),
      ]);
      const hasModelAccess = billingEnabled
        ? await memberHasModelAccess(deps.prisma, { spaceId: space.id, userId: ownerUserId })
        : true;
      if (!hasModelAccess) return { ok: false, skipReason: "no_model_access" } as const;

      return {
        ok: true,
        spaceId: space.id,
        ownerUserId,
        timezone: ownerUser?.timezone ?? null,
        hasEnabledBot,
        hasModelAccess,
      } as const;
    });

    if (!preflight.ok) {
      return { outcome: "skipped", reason: preflight.skipReason };
    }

    const { spaceId, ownerUserId, timezone, hasEnabledBot, hasModelAccess } = preflight;
    const now = input.now ?? deps.now?.() ?? new Date();
    const zone = validTimezoneOrUtc(timezone ?? "UTC");
    const today = wallClock(now, zone).slice(0, 10);
    const endedBefore = latestEndedDate(now);

    return runAsTenant({ spaceId, userId: ownerUserId }, async () => {
      const entryStore = new MemoryEntryStore(deps.prisma);
      await loadSpaceContentKeys(deps.prisma, spaceId);
      await entryStore.ensureSynced("user", null, { spaceId });

      const [sharedDocs, sharedEntryRows, recentRuns, signalRuns] = await Promise.all([
        deps.prisma.memoryDocument.findMany({
          where: { spaceId, scope: "user", botId: null },
          orderBy: [{ updatedAt: "desc" }, { path: "asc" }],
        }),
        deps.prisma.memoryEntry.findMany({
          where: { spaceId, scope: "user", botId: null, supersededById: null },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        }),
        deps.prisma.memoryDreamRun.findMany({
          where: { spaceId, scope: "user", botId: null },
          select: { id: true, status: true, createdAt: true, cursorToSeq: true },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: DREAM_RECENT_RUN_LOOKBACK,
        }),
        deps.prisma.memoryDreamRun.findMany({
          where: {
            spaceId,
            scope: "bot",
            status: { in: ["applied", "noop"] },
            hasSharedSignals: true,
            sharedSignalsConsumedAt: null,
          },
          select: {
            id: true,
            botId: true,
            sharedSignals: true,
            createdAt: true,
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          take: DREAM_MAX_PENDING_SIGNAL_RUNS,
        }),
      ]);

      const pendingSignals: DreamPendingSharedSignal[] = [];
      const consumedSignalRunIds: string[] = [];
      const consumedSignalCountsByRunId: Record<string, number> = {};
      const malformedSignalRunIds: string[] = [];
      for (const row of signalRuns) {
        if (!row.sharedSignals) {
          reportJsonColumnOnce("Skipping empty sharedSignals in memory dream run", {
            table: "memory_dream_runs",
            column: "sharedSignals",
            id: row.id,
          });
          malformedSignalRunIds.push(row.id);
          continue;
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(row.sharedSignals);
        } catch {
          parsedJson = null;
        }
        try {
          const signals = readJsonColumn(
            DreamSharedSignalsSchema,
            parsedJson,
            { table: "memory_dream_runs", column: "sharedSignals", id: row.id },
            "reject",
          );
          consumedSignalRunIds.push(row.id);
          consumedSignalCountsByRunId[row.id] = signals.length;
          for (const signal of signals) {
            pendingSignals.push({
              ...signal,
              runId: row.id,
              sourceBotId: row.botId,
              createdAt: row.createdAt,
            });
          }
        } catch (error) {
          if (error instanceof JsonColumnMismatchError) {
            reportJsonColumnOnce("Skipping malformed sharedSignals in memory dream run", error.row);
            malformedSignalRunIds.push(row.id);
            continue;
          }
          throw error;
        }
      }

      if (
        !input.dryRun &&
        malformedSignalRunIds.length > 0 &&
        typeof deps.prisma.memoryDreamRun.updateMany === "function"
      ) {
        await bestEffort(
          "mark malformed sharedSignals consumed",
          deps.prisma.memoryDreamRun.updateMany({
            where: {
              id: { in: malformedSignalRunIds },
              spaceId,
              sharedSignalsConsumedAt: null,
            },
            data: { sharedSignalsConsumedAt: now },
          }),
        );
      }

      const lastEffectiveRun = await loadLastEffectiveRun(deps.prisma, recentRuns, {
        spaceId,
        scope: "user",
        botId: null,
      });
      const sharedEntries = sharedEntryRows.map(toMemoryEntryRecord);
      const hasModifiedSharedEntries = lastEffectiveRun
        ? sharedEntries.some(
            (entry) =>
              entry.supersededById === null &&
              entry.tier !== "archived" &&
              (entry.updatedAt.getTime() > lastEffectiveRun.createdAt.getTime() ||
                entry.createdAt.getTime() > lastEffectiveRun.createdAt.getTime()),
          )
        : sharedEntries.some((entry) => entry.supersededById === null && entry.tier !== "archived");

      const { l1UsedBytes, l1Heading } = measureL1Bytes(sharedEntries, sharedDocs);
      const maxL1Bytes = botMemoryMaxBytes();
      const candidates = sieveDreamingCandidates(sharedEntries, {
        now,
        endedBefore,
        maxL1Bytes,
        sharedHeading: l1Heading,
      });

      let gateDecision: DreamGateDecision | undefined;
      if (!input.force) {
        gateDecision = evaluateSharedDreamGate({
          now,
          timezone: zone,
          spacePausedOrDeleted: false,
          hasEnabledBot,
          hasModelAccess,
          recentRuns,
          lastEffectiveRunAt: lastEffectiveRun?.createdAt ?? null,
          l1UsedBytes,
          l1MaxBytes: maxL1Bytes,
          hasModifiedSharedEntries,
          hasHotspotCandidate: candidates.promoteToHot.length > 0,
          pendingSignalCount: pendingSignals.length,
          hasExpiredCandidate: candidates.expired.length > 0,
        });
        if (gateDecision.action === "skip") {
          return { outcome: "skipped", reason: gateDecision.skipReason };
        }
        if (gateDecision.action === "expiry_only") {
          return handleExpiryOnly(deps, {
            spaceId,
            userId: ownerUserId,
            scope: "user",
            botId: null,
            endedBefore,
            now,
            dryRun: input.dryRun,
          });
        }
      }

      const signalTargetShortIds = new Set(pendingSignals.map((signal) => signal.targetShortId));
      const { hotEntries, coldEntries } = selectPromptEntries(
        sharedEntries,
        candidates.promoteToHot,
        signalTargetShortIds,
      );
      const allowedEntryShortIds = new Set(
        [...hotEntries, ...coldEntries].map((entry) => entry.shortId),
      );
      const prompt = buildSharedDreamPrompt({
        today,
        hotEntries,
        coldEntries,
        candidates,
        pendingSignals,
        l1UsedBytes,
        l1MaxBytes: maxL1Bytes,
      });
      const { expectedRevisions, expectedSyncedAt } = buildExpectedLocks("user", sharedDocs);
      const triggerReason = effectiveTriggerReason(input.triggerReason, gateDecision);

      return executeDreamModelAndCommit(deps, {
        spaceId,
        userId: ownerUserId,
        scope: "user",
        botId: null,
        threadId: null,
        triggerReason,
        today,
        endedBefore,
        now,
        dryRun: input.dryRun === true,
        skipBilling: input.skipBilling === true,
        deferFailureRecord: input.deferFailureRecord === true,
        lease,
        modelOverride: input.model,
        prompt,
        activeEntries: sharedEntries,
        allowedEntryShortIds,
        allowedScratchpadIds: new Set<string>(),
        allowedReadOnlySharedShortIds: new Set<string>(),
        expectedRevisions,
        expectedSyncedAt,
        cursorFromSeq: null,
        cursorToSeq: null,
        consumedSignalRunIds,
        consumedSignalCountsByRunId,
      });
    });
  });
}

/** Unified entrypoint dispatching `"memory.dream"` jobs or manual/eval invocations by scope. */
export async function runMemoryDreaming(
  deps: MemoryDreamServiceDeps,
  input: RunMemoryDreamingInput,
): Promise<MemoryDreamRunResult> {
  if (input.scope === "bot") {
    if (!input.botId) {
      throw new Error("botId is required when scope is bot");
    }
    return runBotMemoryDream(deps, {
      spaceId: input.spaceId,
      botId: input.botId,
      triggerReason: input.triggerReason,
      force: input.force,
      dryRun: input.dryRun,
      skipBilling: input.skipBilling,
      skipChainShared: input.skipChainShared,
      deferFailureRecord: input.deferFailureRecord,
      now: input.now,
      model: input.model,
    });
  }
  return runSharedMemoryDream(deps, {
    spaceId: input.spaceId,
    triggerReason: input.triggerReason,
    force: input.force,
    dryRun: input.dryRun,
    skipBilling: input.skipBilling,
    deferFailureRecord: input.deferFailureRecord,
    now: input.now,
    model: input.model,
  });
}
