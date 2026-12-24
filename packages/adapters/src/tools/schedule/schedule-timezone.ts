import { routineWakeupJob } from "@rakazo/adapter-kit";
import type { ChatPreferencesPatch } from "@rakazo/contracts";
import { TimeZoneSchema } from "@rakazo/contracts";
import {
  isOneShotRoutineCrons,
  nextCronDateAcross,
  unevenInterval,
  wallClock,
  zonedDateTime,
} from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import { runAsSystemInTransaction } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { routineEnded, routineEndInZone } from "../../routines/routine-end.js";
import { resolveScheduleTiming } from "../schedule-timing.js";
import type { ScheduleToolDeps } from "../schedule-tools.js";

/** The user's saved timezone, so "every morning at 9" means their 9, not UTC's. */
export async function userTimeZone(prisma: PrismaClient, userId: string): Promise<string> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { timezone: true } });
  const timezone = user?.timezone;
  return timezone && TimeZoneSchema.safeParse(timezone).success ? timezone : "UTC";
}

/**
 * The account zone under a share lock, for an insert sharing this transaction: a
 * concurrent zone change either committed first (the fresh row starts in the new zone) or
 * waits for this transaction's lock, and the change then moves the fresh row too.
 */
export async function sharedAccountZone(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<string> {
  const [row] = await tx.$queryRaw<
    Array<{ timezone: string | null }>
  >`SELECT timezone FROM "user" WHERE id = ${userId} FOR SHARE`;
  const timezone = row?.timezone;
  return timezone && TimeZoneSchema.safeParse(timezone).success ? timezone : "UTC";
}

/**
 * Save the account timezone and move the routines that took it: every routine of the user
 * whose zone is the previous account zone keeps its local schedule in the new one, exactly
 * as a schedule_update zone change keeps it. A routine pinned to another zone stays, and so
 * does one stored while the account had no zone, which may be pinned to UTC on purpose.
 * Clearing the zone (`null`) only clears the account: a routine cannot hold no zone.
 * `timezone` is the already-validated zone the caller wants saved; `other` holds the
 * preference fields that came in the same save, so they commit with it or not at all.
 */
export async function changeUserTimezone(
  deps: Pick<ScheduleToolDeps, "prisma" | "jobs"> & {
    events?: Pick<ThreadEvents, "publishSpaceChange">;
  },
  userId: string,
  timezone: string | null,
  other?: ChatPreferencesPatch & {
    locale?: string;
    modelResponseTimeoutMinutes?: number | null;
    botAvatarSet?: string;
    labs?: string[];
    marketingEmailOptOutAt?: Date | null;
  },
  resolveLabs?: (currentLabs: readonly string[]) => string[] | undefined,
): Promise<void> {
  const woken: { id: string; nextRunAt: Date }[] = [];
  const movedSpaces = new Set<string>();
  await deps.prisma.$transaction(async (tx) => {
    // The user's routines sit in every space they own one in, and a tenant scope only
    // sees its own space's rows, so the move runs as an explicit cross-space bypass.
    await runAsSystemInTransaction(tx, "move the user's routines in all their spaces", async () => {
      // The lock serializes overlapping zone saves: each reads the previous zone only
      // after the last save committed, so no routine keeps an intermediate zone.
      await tx.$queryRaw`SELECT id FROM "user" WHERE id = ${userId} FOR UPDATE`;
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { timezone: true, labs: true },
      });
      const nextLabs = user && resolveLabs ? resolveLabs(user.labs) : undefined;
      if (!user || (user.timezone === timezone && !other && nextLabs === undefined)) return;
      await tx.user.update({
        where: { id: userId },
        data: { timezone, ...other, ...(nextLabs === undefined ? {} : { labs: nextLabs }) },
      });
      if (user.timezone === timezone || !timezone || !user.timezone) return;
      // Lock the rows about to move, so a run firing meanwhile cannot advance one between
      // the read and the write: its claim lands after the commit and re-derives from the
      // moved schedule. The read takes only the locked ids: a routine inserted after the
      // locking snapshot is not locked here, and its creator read the zone under a share
      // lock this change waited for, so it already carries the new zone.
      const locked = await tx.$queryRaw<
        Array<{ id: string }>
      >`SELECT id FROM "routines" WHERE "userId" = ${userId} AND timezone = ${user.timezone} FOR UPDATE`;
      const routines = await tx.routine.findMany({
        where: { id: { in: locked.map((row) => row.id) }, userId, timezone: user.timezone },
        select: {
          id: true,
          spaceId: true,
          crons: true,
          timezone: true,
          nextRunAt: true,
          active: true,
          watch: true,
          endsAt: true,
        },
      });
      for (const routine of routines) movedSpaces.add(routine.spaceId);
      // Rows whose next run keeps its instant move their zone label in one write; only
      // the retimed ones need their own fenced update.
      const relabeled: string[] = [];
      for (const routine of routines) {
        const nextRunAt = nextRunAtAfterTimezoneMove(routine, timezone);
        const endsAt = routineEndInZone(routine.endsAt, routine.timezone, timezone);
        if (
          nextRunAt?.getTime() === routine.nextRunAt?.getTime() &&
          endsAt?.getTime() === routine.endsAt?.getTime()
        ) {
          relabeled.push(routine.id);
          continue;
        }
        // The zone and the timing it was computed from are part of the write, so a change
        // that slipped through anyway keeps its advance and the routine its old zone.
        const { count } = await tx.routine.updateMany({
          where: {
            id: routine.id,
            userId,
            timezone: user.timezone,
            nextRunAt: routine.nextRunAt,
          },
          data: { timezone, nextRunAt, endsAt },
        });
        if (count === 1 && routine.active && nextRunAt) {
          woken.push({ id: routine.id, nextRunAt });
        }
      }
      if (relabeled.length) {
        await tx.routine.updateMany({
          where: { id: { in: relabeled }, userId, timezone: user.timezone },
          data: { timezone },
        });
      }
    });
  });
  for (const spaceId of movedSpaces) await deps.events?.publishSpaceChange?.(spaceId, "routines");
  // Enqueue after the commit, like every routine write. The save is committed by now, so
  // a failing enqueue is logged instead of thrown: the reconciler repairs the missed
  // wake, and the caller keeps the successful save. Every wakeup is attempted.
  for (const routine of woken) {
    await deps.jobs
      .enqueue(routineWakeupJob(routine.id, routine.nextRunAt))
      .catch((error: unknown) => {
        getLogger().error("timezone move wakeup enqueue", error);
      });
  }
}

/**
 * The next run after a routine's zone moves with the account: an active repeat keeps its
 * local time in the new zone. Anything else keeps its pending instant — a one-shot is an
 * absolute time, a watch checks on its own interval, and a row with no crons has nothing
 * to retime.
 */
function nextRunAtAfterTimezoneMove(
  routine: {
    crons: string[];
    timezone: string;
    nextRunAt: Date | null;
    active: boolean;
    watch: unknown;
    endsAt: Date | null;
  },
  timezone: string,
): Date | null {
  if (
    !routine.active ||
    routineEnded(routine) ||
    routine.watch != null ||
    isOneShotRoutineCrons(routine.crons) ||
    routine.crons.length === 0
  ) {
    return routine.nextRunAt;
  }
  const due = routine.nextRunAt;
  if (routine.crons.length === 1) {
    let timing: Record<string, unknown> = { cron: routine.crons[0] };
    if (due && due.getTime() > Date.now()) {
      const moved = carriedRunAtForTimezone(
        routine.crons[0] ?? "",
        due,
        routine.timezone,
        timezone,
      );
      if (moved.carried) return moved.carried;
      if (moved.startAt) timing = { cron: routine.crons[0], startAt: moved.startAt };
    }
    const resolved = resolveScheduleTiming(timing, timezone);
    return resolved.ok ? resolved.nextRunAt : routine.nextRunAt;
  }
  // Several crons keep plain cron matches (their interval anchors are unknown), so the
  // pending occurrence's local time is carried the same way; a zone behind restarts from
  // when it was due, so no occurrence is skipped.
  if (due && due.getTime() > Date.now()) {
    const local = zonedDateTime(wallClock(due, routine.timezone), timezone);
    if (local && local.getTime() <= due.getTime()) {
      if (local.getTime() > Date.now()) return local;
      return nextCronDateAcross(routine.crons, new Date(), timezone) ?? routine.nextRunAt;
    }
    return (
      nextCronDateAcross(routine.crons, new Date(due.getTime() - 1), timezone) ?? routine.nextRunAt
    );
  }
  return nextCronDateAcross(routine.crons, new Date(), timezone) ?? routine.nextRunAt;
}

/**
 * The pending occurrence a timezone move keeps. A new timezone alone keeps the next run's
 * local time, so a start set for later holds. In a timezone behind, the first run is the
 * first one from when it was due (`startAt` restarts it there), so none is skipped. An
 * uneven step recurs from its last run: by its fixed gap, which no timezone moves, or by
 * local days, so it keeps its local time either way.
 */
export function carriedRunAtForTimezone(
  cron: string,
  due: Date,
  fromTimezone: string,
  toTimezone: string,
): { carried: Date | null; startAt?: string } {
  const local = zonedDateTime(wallClock(due, fromTimezone), toTimezone);
  const step = unevenInterval(cron);
  if (step && step.unit !== "days") return { carried: due };
  if (local && (step || local.getTime() <= due.getTime())) {
    return { carried: local.getTime() > Date.now() ? local : null };
  }
  return { carried: null, startAt: due.toISOString() };
}
