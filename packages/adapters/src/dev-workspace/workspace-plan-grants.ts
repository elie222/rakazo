import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import type { AuthorizedDevTask } from "./workspace-service-shared.js";

export type DevPlanOperation = "workspace.write" | "workspace.check";

export async function resolveApprovedPlanOperation(
  prisma: PrismaClient,
  input: {
    task: AuthorizedDevTask;
    actorUserId: string;
    operation: DevPlanOperation;
    planVersion: number;
    consumeGrantKey?: string;
  },
) {
  const { task, actorUserId, operation, planVersion, consumeGrantKey } = input;
  const isWrite = operation === "workspace.write";
  if (
    planVersion <= 0 ||
    task.activePlanVersion !== planVersion ||
    task.approvedPlanVersion !== planVersion ||
    task.approvedWorkspaceGeneration !== task.workspaceGeneration
  ) {
    throw new ClientError(
      "FORBIDDEN",
      isWrite
        ? "An approved current plan matching this workspace generation is required before editing files."
        : "An approved current plan matching this workspace generation is required before running checks.",
    );
  }
  const plan = await prisma.devPlanRevision.findUnique({
    where: { taskId_version: { taskId: task.id, version: planVersion } },
  });
  if (plan?.status !== "approved" || plan.workspaceGeneration !== task.workspaceGeneration) {
    throw new ClientError(
      "FORBIDDEN",
      isWrite
        ? "The referenced plan revision is no longer approved."
        : "The current plan revision is no longer approved.",
    );
  }

  const scope = {
    taskId: task.id,
    actorUserId,
    operation,
    planVersion,
    workspaceGeneration: task.workspaceGeneration,
  };
  async function claimGrant(tx: Prisma.TransactionClient) {
    const consumed = { status: "consumed", consumedAt: new Date() };
    if (consumeGrantKey) {
      const claimed = await tx.devPlanGrant.updateMany({
        where: { ...scope, operationKey: consumeGrantKey, status: "granted" },
        data: consumed,
      });
      if (claimed.count !== 1) {
        throw new ClientError(
          "FORBIDDEN",
          isWrite
            ? "Approval grant is missing, already consumed, or invalidated."
            : "Check approval grant is missing, already consumed, or invalidated.",
        );
      }
      return;
    }

    const grant = await tx.devPlanGrant.findFirst({
      where: { ...scope, status: { in: ["granted", "consumed"] } },
      select: { id: true, status: true },
    });
    if (!grant) {
      throw new ClientError(
        "FORBIDDEN",
        isWrite
          ? "No valid write approval grant exists for this plan revision and workspace generation."
          : "Approve checks for this plan before running them.",
      );
    }
    if (grant.status === "granted") {
      await tx.devPlanGrant.update({ where: { id: grant.id }, data: consumed });
    }
  }
  return { plan, claimGrant };
}
