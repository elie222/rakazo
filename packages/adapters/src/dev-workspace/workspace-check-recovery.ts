import type { Prisma } from "@rakazo/db";
import { heldLeases } from "@rakazo/db";
import type { DevWorkspaceDeps } from "./workspace-service-shared.js";
import { taskWriterLeaseKey } from "./workspace-service-shared.js";

type RecoveryDeps = Pick<DevWorkspaceDeps, "prisma" | "events">;

type CheckRecovery =
  | { tx: Prisma.TransactionClient; taskId: string }
  | { deps: RecoveryDeps; taskId: string }
  | { deps: RecoveryDeps; checkId: string };

export async function recoverOrphanedChecks(input: CheckRecovery) {
  const db = "tx" in input ? input.tx : input.deps.prisma;
  const checks = await db.devTaskCheck.findMany({
    where: {
      status: "running",
      ...("checkId" in input ? { id: input.checkId } : { taskId: input.taskId }),
    },
    select: { id: true, taskId: true, spaceId: true, output: true },
  });
  const taskId = "taskId" in input ? input.taskId : checks[0]?.taskId;
  if (!taskId) return "idle";

  // Explicit workspace recovery already holds the writer lease and publishes after commit.
  if ("deps" in input) {
    const key = taskWriterLeaseKey(taskId);
    if ((await heldLeases(db, [key])).has(key)) return "writer-active";
  }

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
  if (changedSpaceId && "deps" in input) {
    await input.deps.events?.publishSpaceChange?.(changedSpaceId, "projects");
  }
  return "idle";
}
