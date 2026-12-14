import type { JobPublisher } from "@autobots/adapter-kit";
import { ModelAccountError, routineWakeupJob } from "@autobots/adapter-kit";
import type { RunErrorKind } from "@autobots/contracts";
import { nextCronDateAcross, nextRoutineRunDateAcross, normalizeRunError } from "@autobots/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@autobots/db";
import { getLogger } from "@autobots/logging";

/** The first account-error failure holds the routine this long; each further one doubles it. */
const ROUTINE_ACCOUNT_BACKOFF_BASE_MS = 5 * 60_000;
const ROUTINE_ACCOUNT_BACKOFF_MAX_MS = 24 * 60 * 60_000;

interface RoutineBackoffDeps {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
}

/**
 * The routine a run belongs to, and who started it. A run started by someone other than the
 * routine's owner, such as a member's test, used their accounts, so it says nothing about the
 * owner's: it neither backs the schedule off nor clears it.
 */
export type RoutineRunRef = { routineId: string; userId: string };

type RoutineSchedule = {
  active: boolean;
  crons: string[];
  timezone: string;
  watch: unknown;
  nextRunAt: Date | null;
  accountFailures: number;
};

/**
 * A rejected key, a model the account may not use or no longer has, or a balance or plan that
 * has run out.
 */
const ACCOUNT_REFUSAL_KINDS = new Set<RunErrorKind>([
  "auth",
  "access",
  "key",
  "credit",
  "spending",
  "model",
]);

/**
 * Whether the provider refused the account in a way that stays refused until the user acts or
 * until the reset it named, with that reset. Rate limits, timeouts, unusable output and periodic
 * limits without a reset time do not count.
 */
export function modelAccountRefusal(error: unknown): { resetAt?: Date } | undefined {
  if (!(error instanceof ModelAccountError)) return undefined;
  const { kind, period, resetAt } = normalizeRunError(error.message);
  if (kind === undefined || !ACCOUNT_REFUSAL_KINDS.has(kind)) return undefined;
  if (resetAt !== undefined) return { resetAt: new Date(resetAt) };
  return period === undefined || period === "none" ? {} : undefined;
}

export function routineAccountBackoffMs(failures: number): number {
  return Math.min(
    ROUTINE_ACCOUNT_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1),
    ROUTINE_ACCOUNT_BACKOFF_MAX_MS,
  );
}

/**
 * A missing or refused model connection of the user's own, or a spent computer allowance, fails
 * every run the same way until the user acts or the period resets, so a frequent routine would
 * keep firing against it. Push
 * its next run out by a gap that doubles with each such failure in a row, or to the reset the
 * provider named, at most a day away.
 */
export async function backOffRoutineAfterAccountError(
  deps: RoutineBackoffDeps,
  run: RoutineRunRef,
  now = new Date(),
  resetAt?: Date,
): Promise<void> {
  await updateSchedule(deps, run, "routine.backoff", (routine) => {
    const accountFailures = routine.accountFailures + 1;
    if (!routine.active || !routine.nextRunAt) return { accountFailures };
    const resumeAt = new Date(
      resetAt
        ? Math.min(resetAt.getTime(), now.getTime() + ROUTINE_ACCOUNT_BACKOFF_MAX_MS)
        : now.getTime() + routineAccountBackoffMs(accountFailures),
    );
    if (routine.nextRunAt >= resumeAt) return { accountFailures };
    // A timer routine keeps its cadence after the gap; a change trigger just checks again then.
    const nextRunAt =
      (routine.watch == null
        ? nextRoutineRunDateAcross(routine.crons, routine.nextRunAt, resumeAt, routine.timezone)
        : null) ?? resumeAt;
    return { accountFailures, nextRunAt };
  });
}

/**
 * A run of the routine got through, so its schedule returns to normal: a held timer routine
 * takes its next occurrence the way turning it back on would.
 */
export async function clearRoutineBackoff(
  deps: RoutineBackoffDeps,
  run: RoutineRunRef,
  now = new Date(),
): Promise<void> {
  // Most completions have nothing to clear; skip the locked write for them.
  const held = await deps.prisma.routine
    .count({
      where: {
        id: run.routineId,
        accountFailures: { gt: 0 },
        userId: run.userId,
      },
    })
    .catch((error: unknown) => {
      getLogger().error("routine.backoff_clear", error);
      return 0;
    });
  if (held === 0) return;
  await updateSchedule(deps, run, "routine.backoff_clear", (routine) => {
    if (routine.accountFailures === 0) return null;
    if (!routine.active || !routine.nextRunAt || routine.watch != null) {
      return { accountFailures: 0 };
    }
    const nextRunAt = nextCronDateAcross(routine.crons, now, routine.timezone);
    return nextRunAt && nextRunAt < routine.nextRunAt
      ? { accountFailures: 0, nextRunAt }
      : { accountFailures: 0 };
  });
}

/**
 * The owner saved a model connection, a new key or a fresh sign-in, which is what their held
 * routines were waiting for. Each returns to its schedule now instead of sitting out a gap of
 * up to a day: a timer routine takes its next occurrence and a change trigger checks right
 * away. One whose account is still refused backs off again from the first gap.
 */
export async function releaseRoutineBackoffs(
  deps: RoutineBackoffDeps,
  userId: string,
  now = new Date(),
): Promise<void> {
  const held = await deps.prisma.routine.findMany({
    where: { userId, accountFailures: { gt: 0 } },
    select: { id: true },
  });
  for (const { id } of held) {
    await updateSchedule(deps, { routineId: id, userId }, "routine.backoff_release", (routine) => {
      if (routine.accountFailures === 0) return null;
      if (!routine.active || !routine.nextRunAt) return { accountFailures: 0 };
      const nextRunAt =
        routine.watch == null ? nextCronDateAcross(routine.crons, now, routine.timezone) : now;
      return nextRunAt && nextRunAt < routine.nextRunAt
        ? { accountFailures: 0, nextRunAt }
        : { accountFailures: 0 };
    });
  }
}

/**
 * Reads and writes the routine under its row lock, so a success and a failure of overlapping
 * runs cannot interleave and undo each other's schedule.
 */
async function updateSchedule(
  deps: RoutineBackoffDeps,
  run: RoutineRunRef,
  logMessage: string,
  change: (routine: RoutineSchedule) => { accountFailures: number; nextRunAt?: Date } | null,
): Promise<void> {
  const { routineId } = run;
  try {
    const changed = await deps.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT id FROM routines WHERE id = ${routineId} FOR UPDATE`;
      const routine = await tx.routine.findUnique({
        where: { id: routineId },
        select: {
          active: true,
          crons: true,
          timezone: true,
          watch: true,
          nextRunAt: true,
          accountFailures: true,
          userId: true,
          spaceId: true,
        },
      });
      if (routine && routine.userId !== run.userId) return null;
      const data = routine ? change(routine) : null;
      if (!routine || !data) return null;
      await tx.routine.update({ where: { id: routineId }, data });
      return { spaceId: routine.spaceId, nextRunAt: data.nextRunAt };
    });
    if (!changed) return;
    await deps.events?.publishSpaceChange?.(changed.spaceId, "routines");
    if (changed.nextRunAt) await deps.jobs.enqueue(routineWakeupJob(routineId, changed.nextRunAt));
  } catch (error) {
    getLogger().error(logMessage, error);
  }
}
