import type { JobPublisher } from "@rakazo/adapter-kit";
import { routineWakeupJob } from "@rakazo/adapter-kit";
import { Prisma } from "@rakazo/db";

// The timer and the reconciler may publish the same occurrence. Serialize with edits and
// preserve a matching wake's retry delay. A sweep can skip a busy row and revisit it later.
export async function enqueueCurrentRoutineWake(
  tx: Prisma.TransactionClient,
  jobs: Pick<JobPublisher, "enqueueIn">,
  routineId: string,
  nextRunAt: Date,
  repair?: { replaceLockedBefore: Date },
) {
  const current = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM routines WHERE id = ${routineId} AND active AND "nextRunAt" = ${nextRunAt}
    FOR UPDATE ${repair ? Prisma.sql`SKIP LOCKED` : Prisma.empty}`;
  if (!current.length) return;
  await jobs.enqueueIn(tx, {
    ...routineWakeupJob(routineId, nextRunAt),
    keepExisting: true,
    ...repair,
  });
}
