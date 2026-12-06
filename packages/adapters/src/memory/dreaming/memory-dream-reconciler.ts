import type { JobPublisher } from "@rakazo/adapter-kit";
import { memoryDreamJob } from "@rakazo/adapter-kit";
import { MEMORY_INDEX_PATH } from "@rakazo/contracts";
import { ACTIVE_RUN_STATUSES, byteLength, validTimezoneOrUtc } from "@rakazo/core";
import { botMemoryMaxBytes } from "@rakazo/core/node/bot-memory-limit";
import type { PrismaClient } from "@rakazo/db";
import { loadSpaceContentKeys, memberHasModelAccess, runAsSystem } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import {
  computeColdStartCutoff,
  computeFailureBackoffUntil,
  DREAM_EMERGENCY_COOLDOWN_MS,
  DREAM_MAX_MESSAGES_PER_RUN,
  DREAM_MIN_NEW_MESSAGES,
  evaluateBotDreamGate,
  evaluateSharedDreamGate,
  IMPORTANCE_VALUES,
  PROMOTE_MIN_HITS,
} from "@rakazo/memory";
import { modelCreditBillingEnabled } from "../../runs/turn/run-model.js";
import { latestEndedDate } from "../memory-expiry.js";
import type { DreamThreadMessageRow } from "./memory-dream-runner.js";
import { isWaitingMessage } from "./memory-dream-runner.js";

const DREAM_RECONCILE_INTERVAL_MS = 60 * 60 * 1000;
const DREAM_RECONCILE_PAGE_SIZE = 100;
const DREAM_RECENT_RUN_LOOKBACK = 20;
const EFFECTIVE_RUN_STATUSES = new Set(["applied", "noop", "reverted"]);

function messageWaitingSelect(botId: string) {
  return {
    id: true,
    steeringMessages: { where: { botId, runId: null }, select: { id: true } },
    sourceRuns: { where: { status: { in: [...ACTIVE_RUN_STATUSES] } }, select: { id: true } },
  };
}

function countNonWaitingPrefix(
  messages: ReadonlyArray<Pick<DreamThreadMessageRow, "steeringMessages" | "sourceRuns">>,
): number {
  const firstWaitingIdx = messages.findIndex(isWaitingMessage);
  return firstWaitingIdx >= 0 ? firstWaitingIdx : messages.length;
}

type BotDreamCandidate = {
  id: string;
  spaceId: string;
  userId: string;
  disabledBuiltinTools: string[];
  thread: { id: string; nextMessageSeq: number } | null;
};

async function evaluateAndEnqueueBotDream(
  deps: { prisma: PrismaClient; jobs: JobPublisher; billingEnabled?: boolean },
  bot: BotDreamCandidate,
  context: { now: Date; endedBefore: string; maxL1Bytes: number; timezone: string | null },
): Promise<boolean> {
  if (!bot.thread) return false;
  const membership = await deps.prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId: bot.spaceId, userId: bot.userId } },
    select: { id: true },
  });
  if (!membership) return false;
  if (
    deps.billingEnabled &&
    !(await memberHasModelAccess(deps.prisma, { spaceId: bot.spaceId, userId: bot.userId }))
  ) {
    return false;
  }

  const { recentRuns, lastEffectiveRun } = await loadRecentAndEffectiveRuns(deps.prisma, {
    spaceId: bot.spaceId,
    scope: "bot",
    botId: bot.id,
  });
  const backoffUntil = computeFailureBackoffUntil(recentRuns);
  if (backoffUntil && context.now.getTime() < backoffUntil.getTime()) return false;

  const isColdStart = lastEffectiveRun?.cursorToSeq == null;
  const cursorFromSeq = lastEffectiveRun?.cursorToSeq ?? -1;
  let newMessageCount = 0;
  if (isColdStart) {
    const recentMessages = (
      await deps.prisma.message.findMany({
        where: {
          threadId: bot.thread.id,
          createdAt: { gte: computeColdStartCutoff(context.now) },
        },
        orderBy: { seq: "desc" },
        take: DREAM_MAX_MESSAGES_PER_RUN,
        select: messageWaitingSelect(bot.id),
      })
    ).reverse();
    newMessageCount = countNonWaitingPrefix(recentMessages);
  } else if (bot.thread.nextMessageSeq - 1 > cursorFromSeq) {
    const incrementalMessages = await deps.prisma.message.findMany({
      where: {
        threadId: bot.thread.id,
        seq: { gt: cursorFromSeq },
      },
      orderBy: { seq: "asc" },
      take: DREAM_MIN_NEW_MESSAGES,
      select: messageWaitingSelect(bot.id),
    });
    newMessageCount = countNonWaitingPrefix(incrementalMessages);
  }

  const expiredEntry = await deps.prisma.memoryEntry.findFirst({
    where: {
      spaceId: bot.spaceId,
      scope: "bot",
      botId: bot.id,
      supersededById: null,
      tier: { not: "archived" },
      expiresAt: { not: null, lt: context.endedBefore },
    },
    select: { id: true },
  });
  const hasExpiredCandidate = Boolean(expiredEntry);

  if (newMessageCount === 0 && !hasExpiredCandidate) return false;

  const elapsedMs = lastEffectiveRun
    ? context.now.getTime() - lastEffectiveRun.createdAt.getTime()
    : Infinity;
  const timezone = validTimezoneOrUtc(context.timezone ?? "UTC");
  const l1UsedBytes =
    newMessageCount >= 1 && elapsedMs >= DREAM_EMERGENCY_COOLDOWN_MS
      ? await loadL1UsedBytes(deps.prisma, {
          spaceId: bot.spaceId,
          scope: "bot",
          botId: bot.id,
        })
      : 0;

  const [hotspotEntry, endsWhenEntry] =
    newMessageCount >= 1 && newMessageCount < DREAM_MIN_NEW_MESSAGES
      ? await Promise.all([
          deps.prisma.memoryEntry.findFirst({
            where: {
              spaceId: bot.spaceId,
              scope: "bot",
              botId: bot.id,
              supersededById: null,
              tier: "cold",
              OR: [
                { hitCount: { gte: PROMOTE_MIN_HITS } },
                { importance: { gte: IMPORTANCE_VALUES.critical } },
              ],
            },
            select: { id: true },
          }),
          deps.prisma.memoryEntry.findFirst({
            where: {
              spaceId: bot.spaceId,
              scope: "bot",
              botId: bot.id,
              supersededById: null,
              tier: { not: "archived" },
              endsWhen: { not: null },
            },
            select: { id: true },
          }),
        ])
      : [null, null];

  const decision = evaluateBotDreamGate({
    now: context.now,
    timezone,
    archived: false,
    memoryReview: true,
    disabledBuiltinTools: bot.disabledBuiltinTools,
    spacePausedOrDeleted: false,
    hasThread: true,
    hasModelAccess: true,
    recentRuns,
    lastEffectiveRunAt: lastEffectiveRun?.createdAt ?? null,
    newMessageCount,
    l1UsedBytes,
    l1MaxBytes: context.maxL1Bytes,
    hasHotspotCandidate: Boolean(hotspotEntry),
    hasEndsWhenCandidate: Boolean(endsWhenEntry),
    hasExpiredCandidate,
  });

  if (decision.action !== "run" && decision.action !== "expiry_only") return false;
  await deps.jobs.enqueue(
    memoryDreamJob({
      spaceId: bot.spaceId,
      scope: "bot",
      botId: bot.id,
      triggerReason: decision.action === "run" ? decision.triggerReason : "nightly",
    }),
  );
  return true;
}

/**
 * Evaluates a single bot right after a completed run and immediately enqueues `memory.dream`
 * if the night-window, emergency-capacity, or expiry gate passes, keeping the hourly sweep as backup.
 */
export async function maybeEnqueueBotMemoryDream(
  deps: {
    prisma: PrismaClient;
    jobs: JobPublisher;
    billingEnabled?: boolean;
    now?: Date;
  },
  bot: BotDreamCandidate,
): Promise<boolean> {
  if (!bot.thread || bot.disabledBuiltinTools.includes("remember")) return false;
  const now = deps.now ?? new Date();
  const endedBefore = latestEndedDate(now);
  const maxL1Bytes = botMemoryMaxBytes();
  return runAsSystem("evaluate post-run memory dreaming", async () => {
    const [owner, billingEnabled] = await Promise.all([
      deps.prisma.user.findUnique({
        where: { id: bot.userId },
        select: { timezone: true },
      }),
      modelCreditBillingEnabled({ prisma: deps.prisma, billingEnabled: deps.billingEnabled }),
    ]);
    return evaluateAndEnqueueBotDream(
      { prisma: deps.prisma, jobs: deps.jobs, billingEnabled },
      bot,
      { now, endedBefore, maxL1Bytes, timezone: owner?.timezone ?? null },
    );
  });
}

export interface ReconcileMemoryDreamsDeps {
  prisma: PrismaClient;
  jobs: JobPublisher;
  now?: Date;
  pageSize?: number;
  billingEnabled?: boolean;
}

export interface ReconcileMemoryDreamsResult {
  botJobsQueued: number;
  sharedJobsQueued: number;
}

async function loadRecentAndEffectiveRuns(
  prisma: PrismaClient,
  where: { spaceId: string; scope: "bot" | "user"; botId: string | null },
) {
  const recentRuns = await prisma.memoryDreamRun.findMany({
    where,
    select: { status: true, createdAt: true, cursorToSeq: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: DREAM_RECENT_RUN_LOOKBACK,
  });
  const lastEffectiveRun =
    recentRuns.find((run) => EFFECTIVE_RUN_STATUSES.has(run.status)) ??
    (await prisma.memoryDreamRun.findFirst({
      where: {
        ...where,
        status: { in: ["applied", "noop", "reverted"] },
      },
      select: { status: true, createdAt: true, cursorToSeq: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    }));
  return { recentRuns, lastEffectiveRun };
}

async function loadL1UsedBytes(
  prisma: PrismaClient,
  where: { spaceId: string; scope: "bot" | "user"; botId: string | null },
): Promise<number> {
  await loadSpaceContentKeys(prisma, where.spaceId);
  const doc = await prisma.memoryDocument.findFirst({
    where: {
      spaceId: where.spaceId,
      scope: where.scope,
      botId: where.botId,
      path: MEMORY_INDEX_PATH,
    },
    select: { content: true },
  });
  return doc ? byteLength(doc.content) : 0;
}

async function resolveSpaceOwner(
  prisma: PrismaClient,
  space: { id: string; createdByUserId: string | null },
): Promise<string | null> {
  if (space.createdByUserId) {
    const creator = await prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: space.id, userId: space.createdByUserId } },
      select: { userId: true },
    });
    if (creator) return creator.userId;
  }
  const owner = await prisma.spaceMember.findFirst({
    where: { spaceId: space.id, role: "owner" },
    select: { userId: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return owner?.userId ?? null;
}

async function loadUserTimezones(
  prisma: PrismaClient,
  userIds: readonly string[],
): Promise<Map<string, string | null>> {
  const uniqueIds = [...new Set(userIds)].filter(Boolean);
  if (uniqueIds.length === 0) return new Map();
  const users = await prisma.user.findMany({
    where: { id: { in: uniqueIds } },
    select: { id: true, timezone: true },
  });
  return new Map(users.map((user) => [user.id, user.timezone]));
}

/**
 * Hourly reconciler wrapper mirroring `createStrategicInitiativeReconciler`:
 * non-blocking sweep at most once every 60 minutes.
 */
export function createMemoryDreamReconciler(deps: {
  prisma: PrismaClient;
  jobs: JobPublisher;
  billingEnabled?: boolean;
  now?: () => Date;
}): () => Promise<void> {
  let lastRun: number | undefined;
  let sweeping = false;
  return async () => {
    const now = deps.now?.() ?? new Date();
    if (
      sweeping ||
      (lastRun !== undefined && now.getTime() - lastRun < DREAM_RECONCILE_INTERVAL_MS)
    ) {
      return;
    }
    sweeping = true;
    void (async () => {
      const billingEnabled = await modelCreditBillingEnabled({
        prisma: deps.prisma,
        billingEnabled: deps.billingEnabled,
      });
      return reconcileMemoryDreams({
        prisma: deps.prisma,
        jobs: deps.jobs,
        now,
        pageSize: DREAM_RECONCILE_PAGE_SIZE,
        billingEnabled,
      });
    })()
      .then(
        () => {
          lastRun = now.getTime();
        },
        (error) => getLogger().error("memory dream sweep", error),
      )
      .finally(() => {
        sweeping = false;
      });
  };
}

/**
 * Keyset-paginated sweep that enqueues `memory.dream` jobs for eligible bots first,
 * then eligible Spaces, using cheap indexed checks and owner timezone before any LLM work.
 */
export async function reconcileMemoryDreams(
  deps: ReconcileMemoryDreamsDeps,
): Promise<ReconcileMemoryDreamsResult> {
  const now = deps.now ?? new Date();
  const pageSize = deps.pageSize ?? DREAM_RECONCILE_PAGE_SIZE;
  const endedBefore = latestEndedDate(now);
  const maxL1Bytes = botMemoryMaxBytes();

  return runAsSystem("reconcile nightly memory dreaming", async () => {
    let botJobsQueued = 0;
    let sharedJobsQueued = 0;

    let botCursor: string | undefined;
    for (;;) {
      const bots = await deps.prisma.bot.findMany({
        where: {
          archivedAt: null,
          memoryReview: true,
          NOT: { disabledBuiltinTools: { has: "remember" } },
          space: { deletingAt: null, pausedAt: null },
          thread: { isNot: null },
          ...(botCursor ? { id: { gt: botCursor } } : {}),
        },
        select: {
          id: true,
          spaceId: true,
          userId: true,
          disabledBuiltinTools: true,
          thread: { select: { id: true, nextMessageSeq: true } },
        },
        orderBy: { id: "asc" },
        take: pageSize,
      });
      if (bots.length === 0) break;
      botCursor = bots[bots.length - 1]!.id;

      const timezones = await loadUserTimezones(
        deps.prisma,
        bots.map((bot) => bot.userId),
      );

      for (const bot of bots) {
        const queued = await evaluateAndEnqueueBotDream(deps, bot, {
          now,
          endedBefore,
          maxL1Bytes,
          timezone: timezones.get(bot.userId) ?? null,
        });
        if (queued) botJobsQueued += 1;
      }
    }

    let spaceCursor: string | undefined;
    for (;;) {
      const spaces = await deps.prisma.space.findMany({
        where: {
          deletingAt: null,
          pausedAt: null,
          bots: { some: { archivedAt: null, memoryReview: true } },
          ...(spaceCursor ? { id: { gt: spaceCursor } } : {}),
        },
        select: {
          id: true,
          createdByUserId: true,
        },
        orderBy: { id: "asc" },
        take: pageSize,
      });
      if (spaces.length === 0) break;
      spaceCursor = spaces[spaces.length - 1]!.id;

      const resolvedOwners = await Promise.all(
        spaces.map(async (space) => ({
          space,
          ownerUserId: await resolveSpaceOwner(deps.prisma, space),
        })),
      );
      const ownerTimezones = await loadUserTimezones(
        deps.prisma,
        resolvedOwners.map((item) => item.ownerUserId).filter((id): id is string => Boolean(id)),
      );

      for (const { space, ownerUserId } of resolvedOwners) {
        if (!ownerUserId) continue;
        if (
          deps.billingEnabled &&
          !(await memberHasModelAccess(deps.prisma, { spaceId: space.id, userId: ownerUserId }))
        ) {
          continue;
        }

        const { recentRuns, lastEffectiveRun } = await loadRecentAndEffectiveRuns(deps.prisma, {
          spaceId: space.id,
          scope: "user",
          botId: null,
        });
        const backoffUntil = computeFailureBackoffUntil(recentRuns);
        if (backoffUntil && now.getTime() < backoffUntil.getTime()) continue;

        const [pendingSignalCount, modifiedEntry, sharedDocs, hotspotEntry, expiredEntry] =
          await Promise.all([
            deps.prisma.memoryDreamRun.count({
              where: {
                spaceId: space.id,
                scope: "bot",
                status: { in: ["applied", "noop"] },
                hasSharedSignals: true,
                sharedSignalsConsumedAt: null,
              },
            }),
            deps.prisma.memoryEntry.findFirst({
              where: {
                spaceId: space.id,
                scope: "user",
                botId: null,
                supersededById: null,
                tier: { not: "archived" },
                ...(lastEffectiveRun
                  ? {
                      OR: [
                        { updatedAt: { gt: lastEffectiveRun.createdAt } },
                        { createdAt: { gt: lastEffectiveRun.createdAt } },
                      ],
                    }
                  : {}),
              },
              select: { id: true },
            }),
            deps.prisma.memoryDocument.findMany({
              where: {
                spaceId: space.id,
                scope: "user",
                botId: null,
              },
              select: { updatedAt: true, entriesSyncedAt: true },
            }),
            deps.prisma.memoryEntry.findFirst({
              where: {
                spaceId: space.id,
                scope: "user",
                botId: null,
                supersededById: null,
                tier: "cold",
                OR: [
                  { hitCount: { gte: PROMOTE_MIN_HITS } },
                  { importance: { gte: IMPORTANCE_VALUES.critical } },
                ],
              },
              select: { id: true },
            }),
            deps.prisma.memoryEntry.findFirst({
              where: {
                spaceId: space.id,
                scope: "user",
                botId: null,
                supersededById: null,
                tier: { not: "archived" },
                expiresAt: { not: null, lt: endedBefore },
              },
              select: { id: true },
            }),
          ]);

        const hasUnsyncedDoc = sharedDocs.some(
          (doc) =>
            doc.entriesSyncedAt === null || doc.entriesSyncedAt.getTime() < doc.updatedAt.getTime(),
        );
        const hasModifiedSharedEntries = Boolean(modifiedEntry) || hasUnsyncedDoc;
        const hasHotspotCandidate = Boolean(hotspotEntry);
        const hasExpiredCandidate = Boolean(expiredEntry);
        const hasChange = hasModifiedSharedEntries || hasHotspotCandidate || pendingSignalCount > 0;

        if (!hasChange && !hasExpiredCandidate) continue;

        const elapsedMs = lastEffectiveRun
          ? now.getTime() - lastEffectiveRun.createdAt.getTime()
          : Infinity;
        const l1UsedBytes =
          hasChange && elapsedMs >= DREAM_EMERGENCY_COOLDOWN_MS
            ? await loadL1UsedBytes(deps.prisma, {
                spaceId: space.id,
                scope: "user",
                botId: null,
              })
            : 0;

        const timezone = validTimezoneOrUtc(ownerTimezones.get(ownerUserId) ?? "UTC");

        const decision = evaluateSharedDreamGate({
          now,
          timezone,
          spacePausedOrDeleted: false,
          hasEnabledBot: true,
          hasModelAccess: true,
          recentRuns,
          lastEffectiveRunAt: lastEffectiveRun?.createdAt ?? null,
          l1UsedBytes,
          l1MaxBytes: maxL1Bytes,
          hasModifiedSharedEntries,
          hasHotspotCandidate,
          pendingSignalCount,
          hasExpiredCandidate,
        });

        if (decision.action === "run" || decision.action === "expiry_only") {
          await deps.jobs.enqueue(
            memoryDreamJob({
              spaceId: space.id,
              scope: "user",
              triggerReason: decision.action === "run" ? decision.triggerReason : "nightly",
            }),
          );
          sharedJobsQueued += 1;
        }
      }
    }

    return { botJobsQueued, sharedJobsQueued };
  });
}
