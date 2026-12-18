import { existsSync } from "node:fs";
import path from "node:path";
import type {
  DevFeedbackSide,
  DevPlanGrant,
  DevPlanRevision,
  DevPlanStep,
  DevTaskCandidate,
  DevTaskCheck,
  DevTaskFeedback,
  ProjectCheckCommand,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { HeldLease, PrismaClient } from "@rakazo/db";
import { assertLeaseHeld, IsolationError } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { CheckRunResult } from "./workspace-checks.js";
import { assertCheckRunnerReady, runNamedProjectCheck } from "./workspace-checks.js";
import type { FileRollbackState } from "./workspace-git.js";
import {
  applyWorkspaceFileEdit,
  captureWorkspaceSnapshot,
  cleanBaseTreeDigest,
  ensureTaskWorktree,
  restoreFileRollbackState,
  verifyLineFeedbackAnchor,
} from "./workspace-git.js";
import {
  detectAuthorizedChecksAtCommit,
  resolveAuthorizedProjectChecks,
  resolveAuthorizedRepository,
} from "./workspace-security.js";
import type { DevWorkspaceDeps, WorkspaceActor } from "./workspace-service-shared.js";
import {
  assertAuthorizedDevTask,
  invalidatePendingTaskGrants,
  mapCandidate,
  mapCheck,
  mapFeedback,
  mapPlanGrant,
  mapPlanRevision,
  parseCandidateFiles,
  parsePlanStringList,
  parseProjectCheckCommands,
  withTaskWriterLease,
  workspaceRequestId,
} from "./workspace-service-shared.js";

async function recordEditIntent(
  prisma: PrismaClient,
  lease: HeldLease,
  taskId: string,
  operationKey: string,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await assertLeaseHeld(tx, lease);
    await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${taskId} FOR UPDATE`;
    const latest = await tx.devTask.findUniqueOrThrow({
      where: { id: taskId },
      select: { activeOperationKey: true, status: true },
    });
    if (latest.activeOperationKey || latest.status === "interrupted") {
      throw new ClientError(
        "CONFLICT",
        "This task was interrupted or already has an active operation. Reconcile before editing.",
      );
    }
    await tx.devTask.update({
      where: { id: taskId },
      data: { activeOperationKey: operationKey },
    });
  });
}

async function commitCandidateEdit(
  prisma: PrismaClient,
  lease: HeldLease,
  input: {
    spaceId: string;
    taskId: string;
    ownerUserId: string;
    workspaceGeneration: number;
    planVersion: number;
    baseCommit: string;
    operationKey: string;
    summary: string;
    snapshot: Awaited<ReturnType<typeof captureWorkspaceSnapshot>>;
  },
) {
  return prisma.$transaction(async (tx) => {
    await assertLeaseHeld(tx, lease);
    await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${input.taskId} FOR UPDATE`;
    const latest = await tx.devTask.findUniqueOrThrow({
      where: { id: input.taskId },
      select: {
        workspaceGeneration: true,
        activePlanVersion: true,
        approvedPlanVersion: true,
        approvedWorkspaceGeneration: true,
        activeOperationKey: true,
      },
    });
    if (
      latest.activeOperationKey !== input.operationKey ||
      latest.workspaceGeneration !== input.workspaceGeneration ||
      latest.activePlanVersion !== input.planVersion ||
      latest.approvedPlanVersion !== input.planVersion ||
      latest.approvedWorkspaceGeneration !== input.workspaceGeneration
    ) {
      throw new ClientError(
        "CONFLICT",
        "Task plan or workspace state changed before this edit could commit.",
      );
    }
    const lastCandidate = await tx.devTaskCandidate.findFirst({
      where: { taskId: input.taskId },
      orderBy: { sequence: "desc" },
      select: { sequence: true },
    });
    const nextSequence = (lastCandidate?.sequence ?? 0) + 1;
    const created = await tx.devTaskCandidate.create({
      data: {
        spaceId: input.spaceId,
        taskId: input.taskId,
        ownerUserId: input.ownerUserId,
        sequence: nextSequence,
        workspaceGeneration: input.workspaceGeneration,
        planVersion: input.planVersion,
        baseCommit: input.baseCommit,
        treeDigest: input.snapshot.treeDigest,
        patchText: input.snapshot.patchText,
        changedFiles: input.snapshot.changedFiles,
        summary: input.summary,
        operationKey: input.operationKey,
      },
    });
    await tx.devTask.update({
      where: { id: input.taskId },
      data: {
        activeCandidateId: created.id,
        activeOperationKey: null,
        interruptionReason: null,
        status: "review",
        lastReconciledAt: new Date(),
        version: { increment: 1 },
      },
    });
    return created;
  });
}

async function settleFailedEditAndRestoreDisk(
  prisma: PrismaClient,
  lease: HeldLease,
  input: {
    taskId: string;
    operationKey: string;
    worktreePath: string;
    baseCommit: string;
    expectedDigest: string;
    extraSecrets?: readonly string[];
    rollback: FileRollbackState | null;
    failure: unknown;
  },
): Promise<void> {
  if (lease.signal.aborted) return;
  if (input.rollback) {
    try {
      restoreFileRollbackState(input.rollback);
    } catch {
      // Fall through so the post-error snapshot detects remaining drift and marks interrupted.
    }
  }
  const postErrorSnapshot = await bestEffort(
    "snapshot workspace after failed edit",
    captureWorkspaceSnapshot({
      worktreePath: input.worktreePath,
      baseCommit: input.baseCommit,
      extraSecrets: input.extraSecrets,
    }),
  );
  const restoredCleanly = postErrorSnapshot?.treeDigest === input.expectedDigest;
  await bestEffort(
    "settle failed workspace edit state",
    prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      await tx.devTask.updateMany({
        where: { id: input.taskId, activeOperationKey: input.operationKey },
        data: restoredCleanly
          ? { activeOperationKey: null }
          : {
              status: "interrupted",
              interruptionReason:
                input.failure instanceof Error
                  ? input.failure.message
                  : "Workspace edit was interrupted.",
            },
      });
    }),
  );
}

async function settleCheckOutcome(
  prisma: PrismaClient,
  lease: HeldLease,
  input: {
    taskId: string;
    checkId: string;
    candidateId: string;
    workspaceGeneration: number;
    planVersion: number;
    result: CheckRunResult;
    driftedDuringCheck: boolean;
  },
) {
  return prisma.$transaction(async (tx) => {
    await assertLeaseHeld(tx, lease);
    await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${input.taskId} FOR UPDATE`;
    const latest = await tx.devTask.findUniqueOrThrow({
      where: { id: input.taskId },
      select: {
        workspaceGeneration: true,
        activeCandidateId: true,
        approvedPlanVersion: true,
      },
    });
    if (
      latest.workspaceGeneration !== input.workspaceGeneration ||
      latest.activeCandidateId !== input.candidateId ||
      latest.approvedPlanVersion !== input.planVersion
    ) {
      throw new ClientError(
        "CONFLICT",
        "Task state changed while the check was running; stale check result was discarded.",
      );
    }
    const updated = await tx.devTaskCheck.update({
      where: { id: input.checkId },
      data: {
        status: input.result.status,
        exitCode: input.result.exitCode,
        output: input.result.output,
        commandSummary: input.result.commandSummary,
        startedAt: input.result.startedAt,
        finishedAt: input.result.finishedAt,
      },
    });
    if (input.driftedDuringCheck) {
      await tx.devTask.update({
        where: { id: input.taskId },
        data: {
          status: "drifted",
          interruptionReason:
            "Workspace files changed while the check was running. Capture drift before relying on results.",
          lastReconciledAt: new Date(),
        },
      });
    } else if (input.result.status === "passed") {
      await tx.devTask.update({
        where: { id: input.taskId },
        data: { status: "verified", lastReconciledAt: new Date(), version: { increment: 1 } },
      });
    }
    return updated;
  });
}

async function resolveTrustedProjectCheck(
  repoPath: string,
  baseCommit: string,
  projectChecks: readonly ProjectCheckCommand[],
  projectName: string,
  checkName: string,
): Promise<ProjectCheckCommand> {
  const configuredCheck = projectChecks.find((check) => check.name === checkName);
  if (!configuredCheck) {
    throw new ClientError(
      "BAD_REQUEST",
      `Check "${checkName}" is not configured on project "${projectName}".`,
    );
  }
  const authorizedCatalog = await detectAuthorizedChecksAtCommit(repoPath, baseCommit);
  const [trusted] = resolveAuthorizedProjectChecks(authorizedCatalog, [configuredCheck]);
  return trusted!;
}

export async function saveDevPlanRevision(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    taskId: string;
    summary: string;
    planSteps: DevPlanStep[];
    writeScope: string[];
    namedChecks: string[];
    createdByActor?: "user" | "bot";
  },
): Promise<DevPlanRevision> {
  const revision = await withTaskWriterLease(deps, input.taskId, async (lease) => {
    const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
      authorizedRoots: deps.config.authorizedRoots,
    });
    const projectChecks = parseProjectCheckCommands(task.project.id, task.project.checkCommands);
    const validCheckNames = new Set(projectChecks.map((check) => check.name));
    for (const checkName of input.namedChecks) {
      if (!validCheckNames.has(checkName)) {
        throw new ClientError(
          "BAD_REQUEST",
          `Unknown project check "${checkName}". Configure it on the project first.`,
        );
      }
    }
    return deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${task.id} FOR UPDATE`;
      const latest = await tx.devTask.findUniqueOrThrow({ where: { id: task.id } });
      if (latest.activeOperationKey) {
        throw new ClientError(
          "CONFLICT",
          "Cannot revise the plan while a workspace operation is active or interrupted. Reconcile first.",
        );
      }
      const nextVersion = latest.activePlanVersion + 1;
      await tx.devPlanRevision.updateMany({
        where: { taskId: task.id, status: { in: ["draft", "approved"] } },
        data: { status: "superseded" },
      });
      await invalidatePendingTaskGrants(tx, task.id, `Superseded by plan v${nextVersion}.`);
      const created = await tx.devPlanRevision.create({
        data: {
          spaceId: actor.spaceId,
          taskId: task.id,
          ownerUserId: actor.userId,
          version: nextVersion,
          workspaceGeneration: latest.workspaceGeneration,
          baseCommit: latest.baseCommit,
          summary: input.summary.trim(),
          planSteps: input.planSteps,
          writeScope: input.writeScope,
          namedChecks: input.namedChecks,
          status: "draft",
          createdByActor: input.createdByActor ?? "user",
        },
      });
      await tx.devTask.update({
        where: { id: task.id },
        data: {
          activePlanVersion: nextVersion,
          approvedPlanVersion: null,
          approvedWorkspaceGeneration: null,
          status:
            latest.status === "drifted" || latest.status === "interrupted"
              ? latest.status
              : "planning",
          version: { increment: 1 },
        },
      });
      return created;
    });
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return mapPlanRevision(revision);
}

export async function approveDevPlanRevision(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    taskId: string;
    planVersion: number;
    workspaceGeneration: number;
    operation: "workspace.write" | "workspace.check";
    operationKey: string;
  },
): Promise<{ plan: DevPlanRevision; grant: DevPlanGrant }> {
  const result = await withTaskWriterLease(deps, input.taskId, async (lease) => {
    const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
      authorizedRoots: deps.config.authorizedRoots,
    });
    return deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${task.id} FOR UPDATE`;
      const latest = await tx.devTask.findUniqueOrThrow({ where: { id: task.id } });
      const existingGrant = await tx.devPlanGrant.findUnique({
        where: { taskId_operationKey: { taskId: task.id, operationKey: input.operationKey } },
      });
      if (existingGrant) {
        if (
          existingGrant.actorUserId !== actor.userId ||
          existingGrant.planVersion !== input.planVersion ||
          existingGrant.workspaceGeneration !== input.workspaceGeneration ||
          existingGrant.operation !== input.operation
        ) {
          throw new ClientError(
            "CONFLICT",
            "Approval operationKey was already used for a different plan revision, generation, or operation.",
          );
        }
        if (
          existingGrant.status === "invalidated" ||
          latest.workspaceGeneration !== existingGrant.workspaceGeneration ||
          latest.activePlanVersion !== existingGrant.planVersion
        ) {
          throw new ClientError(
            "CONFLICT",
            "This approval grant is stale or invalidated and cannot be replayed.",
          );
        }
        const existingPlan = await tx.devPlanRevision.findUniqueOrThrow({
          where: { id: existingGrant.planRevisionId },
        });
        return { plan: existingPlan, grant: existingGrant };
      }
      if (latest.activeOperationKey || latest.status === "interrupted") {
        throw new ClientError(
          "CONFLICT",
          "Cannot approve a plan while a workspace operation is active or interrupted. Reconcile first.",
        );
      }
      if (latest.workspaceGeneration !== input.workspaceGeneration) {
        throw new ClientError(
          "CONFLICT",
          `Approval targets workspace generation ${input.workspaceGeneration}, but task is at generation ${latest.workspaceGeneration}.`,
        );
      }
      if (latest.activePlanVersion !== input.planVersion) {
        throw new ClientError(
          "CONFLICT",
          `Approval targets plan v${input.planVersion}, but current plan is v${latest.activePlanVersion}.`,
        );
      }
      const plan = await tx.devPlanRevision.findUnique({
        where: { taskId_version: { taskId: task.id, version: input.planVersion } },
      });
      if (!plan || plan.workspaceGeneration !== latest.workspaceGeneration) {
        throw new ClientError("CONFLICT", "The requested plan revision is stale or missing.");
      }
      if (plan.status === "superseded" || plan.status === "invalidated") {
        throw new ClientError(
          "CONFLICT",
          "This plan revision was superseded and cannot be approved.",
        );
      }
      const now = new Date();
      const updatedPlan = await tx.devPlanRevision.update({
        where: { id: plan.id },
        data: {
          status: "approved",
          approvedByUserId: actor.userId,
          approvedAt: plan.approvedAt ?? now,
        },
      });
      const grant = await tx.devPlanGrant.create({
        data: {
          spaceId: actor.spaceId,
          taskId: task.id,
          ownerUserId: actor.userId,
          actorUserId: actor.userId,
          planRevisionId: plan.id,
          planVersion: plan.version,
          workspaceGeneration: latest.workspaceGeneration,
          operation: input.operation,
          operationKey: input.operationKey,
          status: "granted",
          grantedAt: now,
        },
      });
      await tx.devTask.update({
        where: { id: task.id },
        data: {
          approvedPlanVersion: plan.version,
          approvedWorkspaceGeneration: latest.workspaceGeneration,
          status:
            latest.status === "drifted" || latest.status === "interrupted"
              ? latest.status
              : "ready",
          version: { increment: 1 },
        },
      });
      return { plan: updatedPlan, grant };
    });
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return {
    plan: mapPlanRevision(result.plan),
    grant: mapPlanGrant(result.grant),
  };
}

function assertEditReplayMatches(
  existing: { planVersion: number; workspaceGeneration: number },
  input: { planVersion: number; workspaceGeneration: number },
): void {
  if (
    existing.planVersion !== input.planVersion ||
    existing.workspaceGeneration !== input.workspaceGeneration
  ) {
    throw new ClientError(
      "CONFLICT",
      "Edit operationKey was already used for a different plan version or workspace generation.",
    );
  }
}

export async function applyApprovedTaskEdit(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    taskId: string;
    planVersion: number;
    workspaceGeneration: number;
    operationKey: string;
    path: string;
    content?: string;
    deleteFile?: boolean;
    summary?: string;
    extraSecrets?: readonly string[];
    consumeGrantKey?: string;
  },
): Promise<DevTaskCandidate> {
  await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
    authorizedRoots: deps.config.authorizedRoots,
  });
  const existing = await deps.prisma.devTaskCandidate.findUnique({
    where: { taskId_operationKey: { taskId: input.taskId, operationKey: input.operationKey } },
  });
  if (existing) {
    assertEditReplayMatches(existing, input);
    return mapCandidate(existing);
  }

  return withTaskWriterLease(deps, input.taskId, async (lease) => {
    const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
      authorizedRoots: deps.config.authorizedRoots,
    });
    const replay = await deps.prisma.devTaskCandidate.findUnique({
      where: { taskId_operationKey: { taskId: task.id, operationKey: input.operationKey } },
    });
    if (replay) {
      assertEditReplayMatches(replay, input);
      return mapCandidate(replay);
    }

    if (task.activeOperationKey || task.status === "interrupted") {
      throw new ClientError(
        "CONFLICT",
        "This task was interrupted mid-operation. Reconcile or recover the workspace before editing.",
      );
    }
    if (task.workspaceGeneration !== input.workspaceGeneration) {
      throw new ClientError(
        "CONFLICT",
        `Stale workspace generation ${input.workspaceGeneration}; current generation is ${task.workspaceGeneration}.`,
      );
    }
    if (
      task.activePlanVersion !== input.planVersion ||
      task.approvedPlanVersion !== input.planVersion ||
      task.approvedWorkspaceGeneration !== task.workspaceGeneration
    ) {
      throw new ClientError(
        "FORBIDDEN",
        "An approved current plan matching this workspace generation is required before editing files.",
      );
    }
    const plan = await deps.prisma.devPlanRevision.findUnique({
      where: { taskId_version: { taskId: task.id, version: input.planVersion } },
    });
    if (plan?.status !== "approved" || plan.workspaceGeneration !== task.workspaceGeneration) {
      throw new ClientError("FORBIDDEN", "The referenced plan revision is no longer approved.");
    }

    const repo = await resolveAuthorizedRepository(
      deps.config.authorizedRoots,
      task.project.repositoryKey,
    );
    const worktreePath = await ensureTaskWorktree({
      stateDir: deps.config.stateDir,
      spaceId: task.spaceId,
      taskId: task.id,
      generation: task.workspaceGeneration,
      repoPath: repo.canonicalPath,
      baseCommit: task.baseCommit,
    });
    if (task.workspacePath !== worktreePath) {
      await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        await tx.devTask.update({
          where: { id: task.id },
          data: { workspacePath: worktreePath },
        });
      });
    }

    const activeCandidate = task.activeCandidateId
      ? await deps.prisma.devTaskCandidate.findFirst({
          where: { id: task.activeCandidateId, taskId: task.id },
        })
      : null;
    const expectedDigest = activeCandidate?.treeDigest ?? cleanBaseTreeDigest(task.baseCommit);
    const preSnapshot = await captureWorkspaceSnapshot({
      worktreePath,
      baseCommit: task.baseCommit,
      extraSecrets: input.extraSecrets,
    });
    if (preSnapshot.treeDigest !== expectedDigest) {
      await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        await tx.devTask.update({
          where: { id: task.id },
          data: {
            status: "drifted",
            interruptionReason:
              "Workspace files diverged from the last saved candidate before this edit. Reconcile first.",
            lastReconciledAt: new Date(),
          },
        });
      });
      throw new ClientError(
        "CONFLICT",
        "Workspace drift detected before edit. Reconcile or capture drift before modifying files.",
      );
    }

    await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      if (input.consumeGrantKey) {
        const grantClaimed = await tx.devPlanGrant.updateMany({
          where: {
            taskId: task.id,
            operationKey: input.consumeGrantKey,
            actorUserId: actor.userId,
            planVersion: plan.version,
            workspaceGeneration: task.workspaceGeneration,
            operation: "workspace.write",
            status: "granted",
          },
          data: { status: "consumed", consumedAt: new Date() },
        });
        if (grantClaimed.count !== 1) {
          throw new ClientError(
            "FORBIDDEN",
            "Approval grant is missing, already consumed, or invalidated.",
          );
        }
        return;
      }
      const activeGrant = await tx.devPlanGrant.findFirst({
        where: {
          taskId: task.id,
          actorUserId: actor.userId,
          planVersion: plan.version,
          workspaceGeneration: task.workspaceGeneration,
          operation: "workspace.write",
          status: { in: ["granted", "consumed"] },
        },
        select: { id: true, status: true },
      });
      if (!activeGrant) {
        throw new ClientError(
          "FORBIDDEN",
          "No valid write approval grant exists for this plan revision and workspace generation.",
        );
      }
      if (activeGrant.status === "granted") {
        await tx.devPlanGrant.update({
          where: { id: activeGrant.id },
          data: { status: "consumed", consumedAt: new Date() },
        });
      }
    });

    lease.signal.throwIfAborted();
    await recordEditIntent(deps.prisma, lease, task.id, input.operationKey);

    const writeScope = parsePlanStringList(plan.id, "writeScope", plan.writeScope);
    let rollback: FileRollbackState | null = null;
    let candidate: Awaited<ReturnType<typeof commitCandidateEdit>>;
    try {
      const editOutcome = await applyWorkspaceFileEdit({
        worktreePath,
        relativePath: input.path,
        writeScope,
        content: input.content,
        deleteFile: input.deleteFile,
        extraSecrets: input.extraSecrets,
      });
      rollback = editOutcome.rollback;
      const snapshot = await captureWorkspaceSnapshot({
        worktreePath,
        baseCommit: task.baseCommit,
        extraSecrets: input.extraSecrets,
      });
      candidate = await commitCandidateEdit(deps.prisma, lease, {
        spaceId: task.spaceId,
        taskId: task.id,
        ownerUserId: task.ownerUserId,
        workspaceGeneration: task.workspaceGeneration,
        planVersion: plan.version,
        baseCommit: task.baseCommit,
        operationKey: input.operationKey,
        summary:
          input.summary?.trim() || `${input.deleteFile ? "Deleted" : "Updated"} ${input.path}`,
        snapshot,
      });
    } catch (error) {
      await settleFailedEditAndRestoreDisk(deps.prisma, lease, {
        taskId: task.id,
        operationKey: input.operationKey,
        worktreePath,
        baseCommit: task.baseCommit,
        expectedDigest,
        extraSecrets: input.extraSecrets,
        rollback,
        failure: error,
      });
      throw error;
    }

    await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
    return mapCandidate(candidate);
  });
}

export async function exportCandidatePatch(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: { taskId: string; candidateId?: string },
): Promise<{
  filename: string;
  candidateId: string;
  baseCommit: string;
  treeDigest: string;
  patchText: string;
}> {
  const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
    includeArchived: true,
    authorizedRoots: deps.config.authorizedRoots,
  });
  const targetCandidateId = input.candidateId ?? task.activeCandidateId;
  if (!targetCandidateId) {
    throw new ClientError("NOT_FOUND", "No candidate diff exists for this task yet.");
  }
  const candidate = await deps.prisma.devTaskCandidate.findFirst({
    where: { id: targetCandidateId, taskId: task.id, spaceId: actor.spaceId },
  });
  if (!candidate) throw new IsolationError();
  const safeSlug = task.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return {
    filename: `${safeSlug || "task"}-c${candidate.sequence}.patch`,
    candidateId: candidate.id,
    baseCommit: candidate.baseCommit,
    treeDigest: candidate.treeDigest,
    patchText: candidate.patchText,
  };
}

export async function submitCandidateFeedback(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    taskId: string;
    candidateId: string;
    path: string;
    side: DevFeedbackSide;
    lineStart: number;
    lineEnd: number;
    selectedText: string;
    comment: string;
    clientNonce?: string;
    threadMessageId?: string;
  },
): Promise<DevTaskFeedback> {
  const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
    authorizedRoots: deps.config.authorizedRoots,
  });
  const requestId = workspaceRequestId(actor, "feedback", task.id, input.clientNonce);
  if (requestId) {
    const existing = await deps.prisma.devTaskFeedback.findUnique({ where: { id: requestId } });
    if (existing) {
      if (
        existing.candidateId !== input.candidateId ||
        existing.path !== input.path ||
        existing.side !== input.side ||
        existing.lineStart !== input.lineStart ||
        existing.lineEnd !== input.lineEnd ||
        existing.selectedText !== input.selectedText ||
        existing.comment !== input.comment.trim()
      )
        throw new ClientError("CONFLICT", "Feedback has changed. Submit it as a new comment.");
      return mapFeedback(existing);
    }
  }
  if (!task.activeCandidateId || task.activeCandidateId !== input.candidateId) {
    throw new ClientError(
      "CONFLICT",
      "Line feedback must target the active candidate. Refresh to review the latest diff.",
    );
  }
  const candidate = await deps.prisma.devTaskCandidate.findFirst({
    where: { id: input.candidateId, taskId: task.id, spaceId: actor.spaceId },
  });
  if (!candidate) throw new IsolationError();
  const changedFiles = parseCandidateFiles(candidate.id, candidate.changedFiles);
  verifyLineFeedbackAnchor({
    changedFiles,
    path: input.path,
    side: input.side,
    lineStart: input.lineStart,
    lineEnd: input.lineEnd,
    selectedText: input.selectedText,
  });
  const data = {
    id: requestId,
    spaceId: actor.spaceId,
    taskId: task.id,
    ownerUserId: actor.userId,
    candidateId: candidate.id,
    authorUserId: actor.userId,
    path: input.path,
    side: input.side,
    lineStart: input.lineStart,
    lineEnd: input.lineEnd,
    selectedText: input.selectedText,
    comment: input.comment.trim(),
    threadMessageId: input.threadMessageId ?? null,
    status: "open",
  };
  const created = requestId
    ? await deps.prisma.devTaskFeedback.upsert({
        where: { id: requestId },
        create: data,
        update: {},
      })
    : await deps.prisma.devTaskFeedback.create({ data });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return mapFeedback(created);
}

function assertCheckReplayMatches(
  existing: { candidateId: string; checkName: string; workspaceGeneration: number },
  input: { candidateId: string; checkName: string; workspaceGeneration?: number },
): void {
  if (
    existing.candidateId !== input.candidateId ||
    existing.checkName !== input.checkName ||
    (input.workspaceGeneration !== undefined &&
      existing.workspaceGeneration !== input.workspaceGeneration)
  ) {
    throw new ClientError(
      "CONFLICT",
      "Check operationKey was already used for a different candidate, check, or generation.",
    );
  }
}

export async function runDevTaskCheck(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    taskId: string;
    candidateId: string;
    checkName: string;
    operationKey: string;
    extraSecrets?: readonly string[];
    consumeGrantKey?: string;
  },
): Promise<DevTaskCheck> {
  await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
    authorizedRoots: deps.config.authorizedRoots,
  });
  const existing = await deps.prisma.devTaskCheck.findUnique({
    where: { taskId_operationKey: { taskId: input.taskId, operationKey: input.operationKey } },
  });
  if (existing) {
    assertCheckReplayMatches(existing, input);
    return mapCheck(existing);
  }

  return withTaskWriterLease(deps, input.taskId, async (lease) => {
    const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
      authorizedRoots: deps.config.authorizedRoots,
    });
    const replay = await deps.prisma.devTaskCheck.findUnique({
      where: { taskId_operationKey: { taskId: task.id, operationKey: input.operationKey } },
    });
    if (replay) {
      assertCheckReplayMatches(replay, {
        ...input,
        workspaceGeneration: task.workspaceGeneration,
      });
      return mapCheck(replay);
    }

    if (task.activeOperationKey || task.status === "interrupted") {
      throw new ClientError(
        "CONFLICT",
        "This task was interrupted mid-operation. Reconcile or recover the workspace before running checks.",
      );
    }
    if (!task.activeCandidateId || task.activeCandidateId !== input.candidateId) {
      throw new ClientError(
        "CONFLICT",
        "Checks must target the active candidate. Re-run against the latest revision.",
      );
    }
    const candidate = await deps.prisma.devTaskCandidate.findFirst({
      where: { id: input.candidateId, taskId: task.id, spaceId: actor.spaceId },
    });
    if (!candidate) throw new IsolationError();
    if (candidate.workspaceGeneration !== task.workspaceGeneration) {
      throw new ClientError(
        "CONFLICT",
        `Candidate belongs to workspace generation ${candidate.workspaceGeneration}, but task is at generation ${task.workspaceGeneration}.`,
      );
    }

    if (
      task.activePlanVersion <= 0 ||
      task.approvedPlanVersion !== task.activePlanVersion ||
      task.approvedWorkspaceGeneration !== task.workspaceGeneration
    ) {
      throw new ClientError(
        "FORBIDDEN",
        "An approved current plan matching this workspace generation is required before running checks.",
      );
    }
    const plan = await deps.prisma.devPlanRevision.findUnique({
      where: { taskId_version: { taskId: task.id, version: task.approvedPlanVersion } },
    });
    if (plan?.status !== "approved" || plan.workspaceGeneration !== task.workspaceGeneration) {
      throw new ClientError("FORBIDDEN", "The current plan revision is no longer approved.");
    }
    const plannedChecks = parsePlanStringList(plan.id, "namedChecks", plan.namedChecks);
    if (!plannedChecks.includes(input.checkName)) {
      throw new ClientError(
        "FORBIDDEN",
        `Check "${input.checkName}" is not listed in the current approved plan's named checks.`,
      );
    }

    const repo = await resolveAuthorizedRepository(
      deps.config.authorizedRoots,
      task.project.repositoryKey,
    );
    const projectChecks = parseProjectCheckCommands(task.project.id, task.project.checkCommands);
    const checkCommand = await resolveTrustedProjectCheck(
      repo.canonicalPath,
      task.baseCommit,
      projectChecks,
      task.project.name,
      input.checkName,
    );
    await assertCheckRunnerReady(checkCommand, deps.config.checkRunnerImage);

    if (!task.workspacePath || !existsSync(path.join(task.workspacePath, ".git"))) {
      throw new ClientError(
        "CONFLICT",
        "Task workspace is not materialized. Apply an edit or reconcile before running checks.",
      );
    }
    const liveSnapshot = await captureWorkspaceSnapshot({
      worktreePath: task.workspacePath,
      baseCommit: task.baseCommit,
      extraSecrets: input.extraSecrets,
    });
    if (
      liveSnapshot.treeDigest !== candidate.treeDigest ||
      liveSnapshot.patchText !== candidate.patchText
    ) {
      await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        await tx.devTask.update({
          where: { id: task.id },
          data: {
            status: "drifted",
            interruptionReason:
              "Workspace files changed since the active candidate was captured. Reconcile before running checks.",
            lastReconciledAt: new Date(),
          },
        });
      });
      throw new ClientError(
        "CONFLICT",
        "Workspace drift detected; cannot bind check receipt to a drifted working tree.",
      );
    }

    const checkRow = await deps.prisma.$transaction(async (tx) => {
      await assertLeaseHeld(tx, lease);
      if (input.consumeGrantKey) {
        const claimed = await tx.devPlanGrant.updateMany({
          where: {
            taskId: task.id,
            operationKey: input.consumeGrantKey,
            actorUserId: actor.userId,
            planVersion: plan.version,
            workspaceGeneration: task.workspaceGeneration,
            operation: "workspace.check",
            status: "granted",
          },
          data: { status: "consumed", consumedAt: new Date() },
        });
        if (claimed.count !== 1) {
          throw new ClientError(
            "FORBIDDEN",
            "Check approval grant is missing, already consumed, or invalidated.",
          );
        }
      } else {
        const validGrant = await tx.devPlanGrant.findFirst({
          where: {
            taskId: task.id,
            actorUserId: actor.userId,
            planVersion: plan.version,
            workspaceGeneration: task.workspaceGeneration,
            operation: { in: ["workspace.check", "workspace.write"] },
            status: { in: ["granted", "consumed"] },
          },
          select: { id: true, status: true, operation: true },
        });
        if (!validGrant) {
          throw new ClientError(
            "FORBIDDEN",
            "No valid approval grant exists for running checks on this plan revision.",
          );
        }
        if (validGrant.operation === "workspace.check" && validGrant.status === "granted") {
          await tx.devPlanGrant.update({
            where: { id: validGrant.id },
            data: { status: "consumed", consumedAt: new Date() },
          });
        }
      }
      return tx.devTaskCheck.create({
        data: {
          spaceId: task.spaceId,
          taskId: task.id,
          ownerUserId: task.ownerUserId,
          candidateId: candidate.id,
          workspaceGeneration: task.workspaceGeneration,
          checkName: checkCommand.name,
          commandSummary: [checkCommand.command, ...checkCommand.args].join(" "),
          operationKey: input.operationKey,
          status: "running",
          startedAt: new Date(),
        },
      });
    });

    let result: CheckRunResult;
    try {
      result = await runNamedProjectCheck({
        worktreePath: task.workspacePath,
        baseCommit: task.baseCommit,
        patchText: candidate.patchText,
        expectedTreeDigest: candidate.treeDigest,
        checkCommand,
        checkRunnerImage: deps.config.checkRunnerImage,
        timeoutMs: deps.config.checkTimeoutMs,
        extraSecrets: input.extraSecrets,
        signal: lease.signal,
      });
    } catch (error) {
      if (!lease.signal.aborted) {
        await bestEffort(
          "mark failed check row interrupted",
          deps.prisma.$transaction(async (tx) => {
            await assertLeaseHeld(tx, lease);
            await tx.devTaskCheck.updateMany({
              where: { id: checkRow.id, status: "running" },
              data: {
                status: "interrupted",
                finishedAt: new Date(),
                output: error instanceof Error ? error.message : "Check execution failed.",
              },
            });
          }),
        );
      }
      throw error;
    }

    const postSnapshot = await captureWorkspaceSnapshot({
      worktreePath: task.workspacePath,
      baseCommit: task.baseCommit,
      extraSecrets: input.extraSecrets,
    });
    const driftedDuringCheck =
      postSnapshot.treeDigest !== candidate.treeDigest ||
      postSnapshot.patchText !== candidate.patchText;

    const settled = await settleCheckOutcome(deps.prisma, lease, {
      taskId: task.id,
      checkId: checkRow.id,
      candidateId: candidate.id,
      workspaceGeneration: task.workspaceGeneration,
      planVersion: plan.version,
      result,
      driftedDuringCheck,
    });

    await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
    return mapCheck(settled);
  });
}

export async function listDevTaskChecks(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: { taskId: string; candidateId?: string },
): Promise<DevTaskCheck[]> {
  const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
    includeArchived: true,
    authorizedRoots: deps.config.authorizedRoots,
  });
  const rows = await deps.prisma.devTaskCheck.findMany({
    where: {
      taskId: task.id,
      ...(input.candidateId ? { candidateId: input.candidateId } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  return rows.map(mapCheck);
}

export async function listDevTaskCandidates(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  taskId: string,
): Promise<DevTaskCandidate[]> {
  const task = await assertAuthorizedDevTask(deps.prisma, actor, taskId, {
    includeArchived: true,
    authorizedRoots: deps.config.authorizedRoots,
  });
  const rows = await deps.prisma.devTaskCandidate.findMany({
    where: { taskId: task.id },
    orderBy: { sequence: "desc" },
  });
  return rows.map(mapCandidate);
}
