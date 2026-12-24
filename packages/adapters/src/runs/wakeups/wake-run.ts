import type { JobPublisher } from "@rakazo/adapter-kit";
import { runContinueJob } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { TAKEOVER_RESUME_CHECKPOINTS } from "../turn/takeover-resume.js";

/**
 * Nudges a committed run to start now, or at `at`. It never rejects: the run row is the durable
 * record and recovery starts a run whose nudge was lost, so a failed nudge must not fail the
 * work that recorded the run. `keepExisting` leaves a wake time the run already has.
 */
export async function wakeRun(
  jobs: Pick<JobPublisher, "enqueue">,
  runId: string,
  options: { at?: Date; keepExisting?: boolean } = {},
): Promise<void> {
  try {
    await jobs.enqueue({
      ...runContinueJob(runId),
      ...(options.at ? { availableAt: options.at } : {}),
      ...(options.keepExisting ? { keepExisting: true } : {}),
    });
  } catch (error) {
    getLogger().error("run wake failed", error, { "run.id": runId });
  }
}

/** A model choice only releases the sender's own quota wait. Stop and a due claim take precedence. */
export async function resumeQuotaWait(
  deps: { prisma: PrismaClient; jobs: JobPublisher },
  actor: { spaceId: string; userId: string },
  botId: string,
) {
  const now = new Date();
  const scope = {
    botId,
    spaceId: actor.spaceId,
    userId: actor.userId,
    modelPinned: false,
  };
  const [quotaRuns, answeredTakeoverRuns] = await Promise.all([
    deps.prisma.run.updateManyAndReturn({
      where: {
        ...scope,
        status: { in: ["queued", "waiting_takeover"] },
        checkpoint: "quota",
      },
      data: { wakeAt: now, checkpoint: null },
      select: { id: true },
    }),
    // An answered takeover turn that hit quota kept its takeover checkpoint instead of "quota".
    deps.prisma.run.updateManyAndReturn({
      where: {
        ...scope,
        status: "queued",
        checkpoint: { in: [...TAKEOVER_RESUME_CHECKPOINTS] },
        wakeAt: { gt: now },
      },
      data: { wakeAt: now },
      select: { id: true },
    }),
  ]);
  const ids = [...new Set([...quotaRuns, ...answeredTakeoverRuns].map(({ id }) => id))];
  await Promise.all(ids.map((id) => wakeRun(deps.jobs, id, { keepExisting: true })));
}
