import type { JobPublisher } from "@rakazo/adapter-kit";
import { ACTIVE_RUN_STATUSES, computerUsingRuns, ONCE_ROUTINE_CRON } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  advisoryLock,
  isPrivateBot,
  isSoloPersonalSpace,
  isSpaceMember,
  isUniqueViolation,
  lockRows,
  memberHasModelAccess,
  PROACTIVE_PREFIX,
  personalOrganizationSlug,
  primaryBotLock,
  STRATEGIC_INITIATIVE_NONCE_PREFIX,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { modelCreditBillingEnabled } from "../runs/turn/run-model.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";
import { proactivePrompt } from "./proactive.prompt.js";
import { initiativePrompt } from "./strategic-initiative.prompt.js";

const PROACTIVE_INTERVAL_MS = 4 * 60 * 60 * 1000;

export { isPersonalCheckIn, PROACTIVE_PREFIX } from "@rakazo/db";

const STRATEGIC_INITIATIVE_INTERVAL_MS = 24 * 60 * 60 * 1000;
// A failed check-in usually means the bot's model setup is broken; retrying daily only repeats it.
const FAILED_CHECK_IN_BACKOFF_MS = 7 * STRATEGIC_INITIATIVE_INTERVAL_MS;
const STALE_SCRATCHPAD_ITEM_MS = 12 * 60 * 60 * 1000;
// Nobody has touched it for two weeks, so it stops counting as open.
const PARK_SCRATCHPAD_ITEM_MS = 14 * STRATEGIC_INITIATIVE_INTERVAL_MS;
const MAX_ITEMS_IN_PROMPT = 5;
const MAX_STALE_ITEMS_SCANNED = 50;
const STRATEGIC_INITIATIVE_SAFE_TOOL_NAMES = new Set(["ask_user"]);

type StrategicBot = {
  id: string;
  spaceId: string;
  userId: string;
  name: string;
  thread: { id: string } | null;
  scratchpadItems: Array<{
    title: string;
    notes: string;
    updatedAt: Date;
  }>;
};

/** A follow-up covers its item until it fires and for a day after, like a check-in. */
function pendingFollowUps(now: Date): Prisma.RoutineWhereInput {
  return {
    crons: { has: ONCE_ROUTINE_CRON },
    OR: [
      { active: true },
      { lastRunAt: { gt: new Date(now.getTime() - STRATEGIC_INITIATIVE_INTERVAL_MS) } },
    ],
  };
}

/**
 * Parks open work nobody has touched for two weeks, so the list holds what is still live.
 * Its own pass, because a busy or waiting bot is skipped by the check-in. Work a pending
 * follow-up covers stays open.
 */
export async function parkForgottenOpenWork(deps: {
  prisma: PrismaClient;
  now: Date;
  pageSize: number;
}): Promise<number> {
  const forgotten = {
    status: "open",
    updatedAt: { lte: new Date(deps.now.getTime() - PARK_SCRATCHPAD_ITEM_MS) },
  };
  const tidied = {
    archivedAt: null,
    dailyCheckIns: true,
    space: { deletingAt: null, pausedAt: null },
  };
  let parked = 0;
  let cursor: string | undefined;
  for (;;) {
    const bots = await deps.prisma.bot.findMany({
      where: {
        ...tidied,
        scratchpadItems: { some: forgotten },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      select: {
        id: true,
        routines: { where: pendingFollowUps(deps.now), select: { id: true } },
      },
      orderBy: { id: "asc" },
      take: deps.pageSize,
    });
    if (bots.length === 0) return parked;
    cursor = bots[bots.length - 1]!.id;
    for (const bot of bots) {
      // The age, coverage and the bot's settings are part of the write, so an item touched or a
      // bot switched off since the read is left alone.
      const { count } = await deps.prisma.scratchpadItem.updateMany({
        where: {
          botId: bot.id,
          bot: tidied,
          ...forgotten,
          ...(bot.routines.length
            ? { NOT: bot.routines.map((routine) => ({ notes: { contains: routine.id } })) }
            : {}),
        },
        data: { status: "parked" },
      });
      if (count > 0) getLogger().info("open_work.parked", { "bot.id": bot.id, count });
      parked += count;
    }
  }
}

function strategicBotEligibility(now: Date, personal = false): Prisma.BotWhereInput {
  return {
    archivedAt: null,
    ...(personal ? { proactiveEnabled: true } : { dailyCheckIns: true }),
    space: { deletingAt: null, pausedAt: null },
    thread: { isNot: null },
    ...(personal
      ? {
          primaryForUserId: { not: null },
          OR: [
            { conversationMode: "private" },
            { conversationMode: "shared", space: { isDefault: true } },
          ],
        }
      : {
          conversationMode: "shared",
          scratchpadItems: {
            some: {
              memberUserId: null,
              status: "open",
              updatedAt: { lte: new Date(now.getTime() - STALE_SCRATCHPAD_ITEM_MS) },
            },
          },
        }),
    runs: {
      none: {
        OR: [
          // A background helper leaves its bot free, so it does not hold off the check-in.
          { status: { in: [...ACTIVE_RUN_STATUSES] }, ...computerUsingRuns() },
          {
            clientNonce: { startsWith: `${STRATEGIC_INITIATIVE_NONCE_PREFIX}:` },
            createdAt: {
              gt: new Date(
                now.getTime() -
                  (personal ? PROACTIVE_INTERVAL_MS : STRATEGIC_INITIATIVE_INTERVAL_MS),
              ),
            },
          },
          {
            clientNonce: { startsWith: `${STRATEGIC_INITIATIVE_NONCE_PREFIX}:` },
            status: "failed",
            createdAt: { gt: new Date(now.getTime() - FAILED_CHECK_IN_BACKOFF_MS) },
          },
        ],
      },
    },
  };
}

/** Hourly cadence for the elected reconciler, including bots skipped by the sweep. */
export function createStrategicInitiativeReconciler(deps: {
  prisma: PrismaClient;
  jobs: JobPublisher;
  billingEnabled?: boolean;
  now?: () => Date;
}): () => Promise<void> {
  let lastRun: number | undefined;
  let sweeping = false;
  return async () => {
    const now = deps.now?.() ?? new Date();
    if (sweeping || (lastRun !== undefined && now.getTime() - lastRun < 60 * 60 * 1000)) return;
    sweeping = true;
    // Runs beside the reconciler pass so a large sweep never delays run recovery.
    void (async () => {
      // Parked first, so a check-in is never spent on work that has just been set aside.
      await bestEffort(
        "park forgotten open work",
        parkForgottenOpenWork({ prisma: deps.prisma, now, pageSize: 100 }),
      );
      const billingEnabled = await modelCreditBillingEnabled(deps);
      await bestEffort(
        "personal check-ins",
        reconcilePersonalCheckIns({ ...deps, now, billingEnabled, pageSize: 100 }),
      );
      return reconcileStrategicInitiatives({
        prisma: deps.prisma,
        jobs: deps.jobs,
        billingEnabled,
        now,
        pageSize: 100,
      });
    })()
      .then(
        () => {
          lastRun = now.getTime();
        },
        (error) => getLogger().error("strategic initiative sweep", error),
      )
      .finally(() => {
        sweeping = false;
      });
  };
}

/**
 * Daily strategic sweep: stale open scratchpad work gets one proactive check.
 *
 * The run is a routine-trigger turn so it may choose `NO_RESPONSE` when there is
 * nothing high-signal to report, instead of posting routine noise.
 */
export async function reconcileStrategicInitiatives(deps: {
  prisma: PrismaClient;
  jobs: JobPublisher;
  now: Date;
  pageSize: number;
  billingEnabled?: boolean;
}): Promise<number> {
  const eligibleWhere = strategicBotEligibility(deps.now);
  let queued = 0;
  let cursor: string | undefined;
  for (;;) {
    const bots = await deps.prisma.bot.findMany({
      where: { ...eligibleWhere, ...(cursor ? { id: { gt: cursor } } : {}) },
      select: {
        id: true,
        spaceId: true,
        userId: true,
        name: true,
        thread: { select: { id: true } },
        scratchpadItems: {
          where: {
            memberUserId: null,
            status: "open",
            updatedAt: { lte: new Date(deps.now.getTime() - STALE_SCRATCHPAD_ITEM_MS) },
          },
          select: { title: true, notes: true, updatedAt: true },
          orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
          take: MAX_STALE_ITEMS_SCANNED,
        },
        routines: { where: pendingFollowUps(deps.now), select: { id: true } },
      },
      orderBy: { id: "asc" },
      take: deps.pageSize,
    });

    if (bots.length === 0) break;
    cursor = bots[bots.length - 1]!.id;
    for (const bot of bots) {
      // The free checks first, so a bot with nothing to plan costs no queries.
      if (!bot.thread) continue;
      const scratchpadItems = bot.scratchpadItems
        .filter((item) => !bot.routines.some((routine) => item.notes.includes(routine.id)))
        .slice(0, MAX_ITEMS_IN_PROMPT);
      if (scratchpadItems.length === 0) continue;
      if (!(await isSpaceMember(deps.prisma, bot))) continue;
      // The bot's person pays: a guest's run is decided by their own plan, not the space's.
      if (deps.billingEnabled && !(await memberHasModelAccess(deps.prisma, bot))) continue;
      const runId = await queueStrategicInitiativeRun(deps, { ...bot, scratchpadItems }, deps.now);
      if (!runId) continue;
      queued += 1;
      await wakeRun(deps.jobs, runId);
    }
  }
  return queued;
}

export async function reconcilePersonalCheckIns(deps: {
  prisma: PrismaClient;
  jobs: JobPublisher;
  now: Date;
  pageSize: number;
  billingEnabled?: boolean;
}) {
  let cursor: string | undefined;
  for (;;) {
    const bots = await deps.prisma.bot.findMany({
      where: {
        ...strategicBotEligibility(deps.now, true),
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      orderBy: { id: "asc" },
      take: deps.pageSize,
      select: { id: true, spaceId: true, userId: true, conversationMode: true },
    });
    if (!bots.length) return;
    cursor = bots.at(-1)!.id;
    for (const bot of bots) {
      const scope = { spaceId: bot.spaceId, userId: bot.userId };
      const privateBot = isPrivateBot(bot);
      if (!privateBot && !(await isSoloPersonalSpace(deps.prisma, bot.spaceId, bot.userId)))
        continue;
      const thread = await deps.prisma.thread.findFirst({
        where: privateBot
          ? { spaceId: bot.spaceId, memberBotId: bot.id, memberUserId: bot.userId }
          : { spaceId: bot.spaceId, botId: bot.id },
        select: {
          id: true,
          messages: {
            where: {
              role: "user",
              authorUserId: bot.userId,
              createdAt: {
                gt: new Date(deps.now.getTime() - 7 * STRATEGIC_INITIATIVE_INTERVAL_MS),
              },
            },
            select: { createdAt: true },
            orderBy: { seq: "desc" },
            take: 1,
          },
        },
      });
      const lastMessage = thread?.messages[0]?.createdAt;
      if (!thread || !lastMessage) continue;
      const source = await deps.prisma.connection.findFirst({
        where: { ...scope, organizationId: null, status: "connected" },
        select: { id: true },
      });
      // Without a connected source, revisit an unresolved conversation once after a day.
      if (!source && deps.now.getTime() - lastMessage.getTime() < STRATEGIC_INITIATIVE_INTERVAL_MS)
        continue;
      if (deps.billingEnabled && !(await memberHasModelAccess(deps.prisma, scope))) continue;
      const id = await queueStrategicInitiativeRun(
        deps,
        {
          id: bot.id,
          ...scope,
          thread,
          personal: true,
          privateBot,
          chatOnlySince: source ? undefined : lastMessage,
        },
        deps.now,
      );
      if (id) await wakeRun(deps.jobs, id);
    }
  }
}

export function isStrategicInitiativeRun(input: {
  trigger: string;
  clientNonce?: string | null;
}): boolean {
  if (input.trigger !== "routine") return false;
  const nonce = input.clientNonce?.trim();
  return Boolean(nonce?.startsWith(`${STRATEGIC_INITIATIVE_NONCE_PREFIX}:`));
}

/** Strategic sweeps are read-mostly and user-facing: no autonomous side effects. */
export function filterStrategicInitiativeTools<T extends { name: string }>(
  tools: readonly T[],
  input: { trigger: string; clientNonce: string | null | undefined },
): T[] {
  if (!isStrategicInitiativeRun(input)) return [...tools];
  return tools.filter((tool) => strategicInitiativeToolAllowed(tool.name, input));
}

/** Enforced at dispatch too: model tool declarations are not an authorization boundary. */
export function strategicInitiativeToolAllowed(
  name: string,
  run: { trigger: string; clientNonce?: string | null },
): boolean {
  return !isStrategicInitiativeRun(run) || STRATEGIC_INITIATIVE_SAFE_TOOL_NAMES.has(name);
}

function strategicInitiativeNonce(botId: string, now: Date): string {
  const bucket = Math.floor(now.getTime() / STRATEGIC_INITIATIVE_INTERVAL_MS);
  return `${STRATEGIC_INITIATIVE_NONCE_PREFIX}:${botId}:${bucket}`;
}

async function queueStrategicInitiativeRun(
  deps: { prisma: PrismaClient },
  bot:
    | StrategicBot
    | (Pick<StrategicBot, "id" | "spaceId" | "userId" | "thread"> & {
        personal: true;
        privateBot: boolean;
        chatOnlySince?: Date;
      }),
  now: Date,
): Promise<string | null> {
  const personal = "personal" in bot;
  const nonce = personal
    ? `${PROACTIVE_PREFIX}${bot.id}:${Math.floor(now.getTime() / PROACTIVE_INTERVAL_MS)}`
    : strategicInitiativeNonce(bot.id, now);
  try {
    return await deps.prisma.$transaction(async (tx) => {
      // Recheck after the lock so concurrent sweeps and a user starting work cannot race this claim.
      await lockRows(tx, { threads: bot.thread!.id });
      if (personal) {
        // Serialize the allowance with primary-bot changes. Failed and silent runs count too.
        await advisoryLock(tx, primaryBotLock(bot.userId));
      }
      const eligible = await tx.bot.findFirst({
        where: {
          id: bot.id,
          ...strategicBotEligibility(now, personal),
          ...(personal
            ? {
                userId: bot.userId,
                primaryForUserId: bot.userId,
                ...(bot.privateBot
                  ? {
                      conversationMode: "private",
                      memberThreads: { some: { id: bot.thread!.id, memberUserId: bot.userId } },
                      space: {
                        deletingAt: null,
                        pausedAt: null,
                        memberships: { some: { userId: bot.userId } },
                      },
                    }
                  : {
                      conversationMode: "shared",
                      thread: { id: bot.thread!.id },
                      space: {
                        deletingAt: null,
                        pausedAt: null,
                        isDefault: true,
                        createdByUserId: bot.userId,
                        organization: { slug: personalOrganizationSlug(bot.userId) },
                        memberships: {
                          some: { userId: bot.userId },
                          none: { userId: { not: bot.userId } },
                        },
                      },
                    }),
              }
            : {
                space: {
                  deletingAt: null,
                  pausedAt: null,
                  memberships: { some: { userId: bot.userId } },
                },
              }),
        },
        select: { id: true },
      });
      if (!eligible) return null;
      if (personal) {
        const checks = await tx.run.findMany({
          where: {
            userId: bot.userId,
            spaceId: bot.spaceId,
            trigger: "routine",
            clientNonce: { startsWith: PROACTIVE_PREFIX },
            createdAt: {
              gt: bot.chatOnlySince ?? new Date(now.getTime() - STRATEGIC_INITIATIVE_INTERVAL_MS),
            },
          },
          orderBy: { createdAt: "desc" },
          select: { id: true },
          take: 4,
        });
        if (checks.length >= (bot.chatOnlySince ? 1 : 4)) return null;
      }
      const existing = await tx.run.findUnique({
        where: { spaceId_clientNonce: { spaceId: bot.spaceId, clientNonce: nonce } },
        select: { id: true },
      });
      if (existing) return null;
      const run = await tx.run.create({
        data: {
          spaceId: bot.spaceId,
          botId: bot.id,
          threadId: bot.thread!.id,
          prompt: personal ? proactivePrompt : initiativePrompt(bot),
          userId: bot.userId,
          status: "queued",
          trigger: "routine",
          clientNonce: nonce,
        },
        select: { id: true },
      });
      return run.id;
    }, THREAD_LOCK_TRANSACTION_OPTIONS);
  } catch (error) {
    if (isUniqueViolation(error)) return null;
    throw error;
  }
}
