import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import type { AuthorizedDevTask } from "./workspace-service-shared.js";

export type DevPlanOperation = "workspace.write" | "workspace.check";

const approvalErrors = {
  "workspace.write": {
    stalePlan:
      "An approved current plan matching this workspace generation is required before editing files.",
    unapprovedRevision: "The referenced plan revision is no longer approved.",
    missingGrant:
      "No valid write approval grant exists for this plan revision and workspace generation.",
  },
  "workspace.check": {
    stalePlan:
      "An approved current plan matching this workspace generation is required before running checks.",
    unapprovedRevision: "The current plan revision is no longer approved.",
    missingGrant: "Approve checks for this plan before running them.",
  },
};

export async function resolveApprovedPlanOperation(
  prisma: PrismaClient,
  input: {
    task: AuthorizedDevTask;
    actorUserId: string;
    operation: DevPlanOperation;
    planVersion: number;
  },
) {
  const { task, actorUserId, operation, planVersion } = input;
  const errors = approvalErrors[operation];
  if (
    planVersion <= 0 ||
    task.activePlanVersion !== planVersion ||
    task.approvedPlanVersion !== planVersion ||
    task.approvedWorkspaceGeneration !== task.workspaceGeneration
  ) {
    throw new ClientError("FORBIDDEN", errors.stalePlan);
  }
  const plan = await prisma.devPlanRevision.findUnique({
    where: { taskId_version: { taskId: task.id, version: planVersion } },
  });
  if (plan?.status !== "approved" || plan.workspaceGeneration !== task.workspaceGeneration) {
    throw new ClientError("FORBIDDEN", errors.unapprovedRevision);
  }

  async function claimGrant(tx: Prisma.TransactionClient) {
    const grant = await tx.devPlanGrant.findFirst({
      where: {
        taskId: task.id,
        actorUserId,
        operation,
        planVersion,
        workspaceGeneration: task.workspaceGeneration,
        status: { in: ["granted", "consumed"] },
      },
      select: { id: true, status: true },
    });
    if (!grant) throw new ClientError("FORBIDDEN", errors.missingGrant);
    if (grant.status === "granted") {
      await tx.devPlanGrant.update({
        where: { id: grant.id },
        data: { status: "consumed", consumedAt: new Date() },
      });
    }
  }
  return { plan, claimGrant };
}
