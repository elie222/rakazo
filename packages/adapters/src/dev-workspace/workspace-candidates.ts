import type { Prisma } from "@rakazo/db";
import type { captureWorkspaceSnapshot } from "./workspace-git.js";
import type { AuthorizedDevTask } from "./workspace-service-shared.js";

export interface CandidatePublication {
  task: AuthorizedDevTask;
  operationKey: string;
  summary: string;
  snapshot: Awaited<ReturnType<typeof captureWorkspaceSnapshot>>;
}

export async function publishTaskCandidateSnapshot(
  tx: Prisma.TransactionClient,
  input: CandidatePublication,
) {
  const { task } = input;
  const latestCandidate = await tx.devTaskCandidate.findFirst({
    where: { taskId: task.id },
    orderBy: { sequence: "desc" },
    select: { sequence: true },
  });
  const createdCandidate = await tx.devTaskCandidate.create({
    data: {
      spaceId: task.spaceId,
      taskId: task.id,
      ownerUserId: task.ownerUserId,
      sequence: (latestCandidate?.sequence ?? 0) + 1,
      workspaceGeneration: task.workspaceGeneration,
      planVersion: task.activePlanVersion,
      baseCommit: task.baseCommit,
      treeDigest: input.snapshot.treeDigest,
      patchText: input.snapshot.patchText,
      changedFiles: input.snapshot.changedFiles,
      summary: input.summary,
      operationKey: input.operationKey,
    },
  });
  await tx.devTask.update({
    where: { id: task.id },
    data: {
      activeCandidateId: createdCandidate.id,
      activeOperationKey: null,
      interruptionReason: null,
      status: "review",
      lastReconciledAt: new Date(),
      version: { increment: 1 },
    },
  });
  return createdCandidate;
}
