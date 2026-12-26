import type { JobPublisher } from "@rakazo/adapter-kit";
import { routineWakeupJob } from "@rakazo/adapter-kit";
import { firstWatchCheck, hasRoutineEvents, inboundRoutineModelRefusal } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { isOneShotRoutineCrons, nextCronDateAcross } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  assertCanChangeLockedBot,
  restoreBotUnderComputerQuota,
  withTransactionRetry,
} from "@rakazo/db";

interface ResumeDeps {
  prisma: PrismaClient;
  jobs: JobPublisher;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
}

export async function restoreBotAndRoutines(
  deps: ResumeDeps,
  actor: Actor,
  bot: { id: string; archivedAt: Date | null; computer: { id: string; userId: string } | null },
) {
  if (bot.archivedAt) {
    await withTransactionRetry(() =>
      deps.prisma.$transaction(async (tx) => {
        if (bot.computer) {
          await restoreBotUnderComputerQuota(tx, {
            userId: bot.computer.userId,
            botId: bot.id,
            computerId: bot.computer.id,
          });
        } else {
          await tx.bot.update({ where: { id: bot.id }, data: { archivedAt: null } });
        }
        await assertCanChangeLockedBot(tx, actor, bot.id);
      }),
    );
  }
  await resumeRoutinesAfterRestore(deps, actor.userId, [bot.id], actor);
}

/**
 * Turns back on the routines that archiving these bots turned off, each on its next occurrence
 * from now. A one-time routine stays off: archiving dropped the time it was set for. Safe to
 * repeat, so a restore that failed part-way is finished by restoring again. Only the restoring
 * member's own routines resume: a routine runs with its owner's accounts, so another member's
 * stays off until they turn it on.
 */
export async function resumeRoutinesAfterRestore(
  deps: ResumeDeps,
  userId: string,
  botIds: string[],
  actor?: Actor,
) {
  if (botIds.length === 0) return;
  // Only while it is still marked and its bot is still restored.
  const marked = {
    botId: { in: botIds },
    userId,
    resumeOnRestore: true,
    bot: { archivedAt: null },
  };
  const routines = await deps.prisma.routine.findMany({
    where: marked,
    select: { id: true, spaceId: true },
  });
  for (const { id, spaceId } of routines) {
    // Under the row lock, so the schedule is computed from the routine as it stands, and with
    // its wakeup in the same transaction, so a routine is never on without one.
    const resume = async (tx: Prisma.TransactionClient) => {
      // Serialize inherited model checks with bot edits even on group restore.
      await tx.$queryRaw`SELECT r.id FROM routines r JOIN bots b ON b.id = r."botId"
        WHERE r.id = ${id} FOR UPDATE OF r, b`;
      const routine = await tx.routine.findFirst({
        where: { ...marked, id },
        select: {
          botId: true,
          active: true,
          crons: true,
          timezone: true,
          watch: true,
          modelProvider: true,
          bot: { select: { modelProvider: true } },
          webhookEnabled: true,
          githubEnabled: true,
          messageProvider: true,
          emailSenders: true,
          spaceEvents: true,
          subscriptions: true,
        },
      });
      if (!routine) return;
      if (actor) await assertCanChangeLockedBot(tx, actor, routine.botId);
      // Restoring the bot must not re-enable a trigger that can no longer run.
      if (
        routine.active ||
        isOneShotRoutineCrons(routine.crons) ||
        ((hasRoutineEvents(routine) ||
          (Array.isArray(routine.spaceEvents) && routine.spaceEvents.length > 0)) &&
          (await inboundRoutineModelRefusal(
            tx,
            { userId, spaceId },
            routine.modelProvider ?? routine.bot.modelProvider,
          )))
      ) {
        await tx.routine.update({ where: { id }, data: { resumeOnRestore: false } });
        return;
      }
      const nextRunAt =
        routine.watch != null
          ? firstWatchCheck()
          : nextCronDateAcross(routine.crons, new Date(), routine.timezone);
      await tx.routine.update({
        where: { id },
        data: { active: true, nextRunAt, resumeOnRestore: false },
      });
      if (nextRunAt) await deps.jobs.enqueueIn(tx, routineWakeupJob(id, nextRunAt));
    };
    await withTransactionRetry(() =>
      deps.prisma.$transaction(resume, { isolationLevel: "Serializable" }),
    );
  }
  for (const spaceId of new Set(routines.map((routine) => routine.spaceId)))
    await deps.events?.publishSpaceChange?.(spaceId, "routines");
}
