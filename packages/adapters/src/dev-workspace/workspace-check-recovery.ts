import type { Prisma } from "@rakazo/db";
import type { DevWorkspaceDeps } from "./workspace-service-shared.js";
import { isTaskWriterActive } from "./workspace-service-shared.js";

type CheckTarget = { taskId: string } | { checkId: string };

function runningChecks(db: Prisma.TransactionClient, target: CheckTarget) {
  return db.devTaskCheck.findMany({
    where: {
      status: "running",
      ...("checkId" in target ? { id: target.checkId } : { taskId: target.taskId }),
    },
    select: { id: true, taskId: true, spaceId: true, output: true },
  });
}

async function markInterrupted(
  db: Prisma.TransactionClient,
  checks: Awaited<ReturnType<typeof runningChecks>>,
) {
  const finishedAt = new Date();
  let changedSpaceId: string | undefined;
  for (const check of checks) {
    const result = await db.devTaskCheck.updateMany({
      where: { id: check.id, status: "running" },
      data: {
        status: "interrupted",
        finishedAt,
        output: check.output.trim()
          ? `${check.output.trim()}\n[Check interrupted before completion]`
          : "Check was interrupted before completion.",
      },
    });
    if (result.count) changedSpaceId = check.spaceId;
  }
  return changedSpaceId;
}

// Explicit workspace recovery holds the writer lease and publishes after commit.
export async function interruptRunningChecks(tx: Prisma.TransactionClient, taskId: string) {
  await markInterrupted(tx, await runningChecks(tx, { taskId }));
}

export async function recoverOrphanedChecks(
  deps: Pick<DevWorkspaceDeps, "prisma" | "events">,
  target: CheckTarget,
) {
  const checks = await runningChecks(deps.prisma, target);
  const first = checks[0];
  if (!first) return "idle";

  // A writer can start a check between the task's initial lease lookup and this read.
  if (await isTaskWriterActive(deps.prisma, first.taskId)) return "writer-active";
  const changedSpaceId = await markInterrupted(deps.prisma, checks);
  if (changedSpaceId) await deps.events?.publishSpaceChange?.(changedSpaceId, "projects");
  return "idle";
}
