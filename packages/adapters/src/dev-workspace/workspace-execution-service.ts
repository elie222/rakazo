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
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { IsolationError, withLease } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { runNamedProjectCheck } from "./workspace-checks.js";
import {
  applyWorkspaceFileEdit,
  captureWorkspaceSnapshot,
  cleanBaseTreeDigest,
  ensureTaskWorktree,
  verifyLineFeedbackAnchor,
} from "./workspace-git.js";
import { resolveAuthorizedRepository } from "./workspace-security.js";
import type { DevWorkspaceDeps, WorkspaceActor } from "./workspace-service-shared.js";
import {
  assertAuthorizedDevTask,
  mapCandidate,
  mapCheck,
  mapFeedback,
  mapPlanGrant,
  mapPlanRevision,
  parseCandidateFiles,
  parsePlanStringList,
  parseProjectCheckCommands,
  TASK_WRITER_LEASE_TTL_MS,
  taskWriterLeaseKey,
  workspaceRequestId,
} from "./workspace-service-shared.js";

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
  const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId);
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
  const revision = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${task.id} FOR UPDATE`;
    const latest = await tx.devTask.findUniqueOrThrow({ where: { id: task.id } });
    const nextVersion = latest.activePlanVersion + 1;
    // Supersede earlier drafts/approvals and invalidate every pending grant.
    await tx.devPlanRevision.updateMany({
      where: { taskId: task.id, status: { in: ["draft", "approved"] } },
      data: { status: "superseded" },
    });
    await tx.devPlanGrant.updateMany({
      where: { taskId: task.id, status: "granted" },
      data: {
        status: "invalidated",
        invalidatedAt: new Date(),
        invalidationReason: `Superseded by plan v${nextVersion}.`,
      },
    });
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
  const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId);
  const result = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${task.id} FOR UPDATE`;
    const latest = await tx.devTask.findUniqueOrThrow({ where: { id: task.id } });
    // Idempotent replay by operationKey if the same grant already exists.
    const existingGrant = await tx.devPlanGrant.findUnique({
      where: { taskId_operationKey: { taskId: task.id, operationKey: input.operationKey } },
    });
    if (existingGrant) {
      const existingPlan = await tx.devPlanRevision.findUniqueOrThrow({
        where: { id: existingGrant.planRevisionId },
      });
      return { plan: existingPlan, grant: existingGrant };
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
          latest.status === "drifted" || latest.status === "interrupted" ? latest.status : "ready",
        version: { increment: 1 },
      },
    });
    return { plan: updatedPlan, grant };
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return {
    plan: mapPlanRevision(result.plan),
    grant: mapPlanGrant(result.grant),
  };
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
  // Fast idempotency check before taking writer lease.
  await assertAuthorizedDevTask(deps.prisma, actor, input.taskId);
  const existing = await deps.prisma.devTaskCandidate.findUnique({
    where: { taskId_operationKey: { taskId: input.taskId, operationKey: input.operationKey } },
  });
  if (existing) return mapCandidate(existing);

  return withLease(
    deps.prisma,
    taskWriterLeaseKey(input.taskId),
    { ttlMs: TASK_WRITER_LEASE_TTL_MS },
    async () => {
      // Re-verify authorization and idempotency inside the writer lease.
      const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId);
      const replay = await deps.prisma.devTaskCandidate.findUnique({
        where: { taskId_operationKey: { taskId: task.id, operationKey: input.operationKey } },
      });
      if (replay) return mapCandidate(replay);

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

      // Verify authorized repository and check drift before mutating disk!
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
        await deps.prisma.devTask.update({
          where: { id: task.id },
          data: { workspacePath: worktreePath },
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
        await deps.prisma.devTask.update({
          where: { id: task.id },
          data: {
            status: "drifted",
            interruptionReason:
              "Workspace files diverged from the last saved candidate before this edit. Reconcile first.",
            lastReconciledAt: new Date(),
          },
        });
        throw new ClientError(
          "CONFLICT",
          "Workspace drift detected before edit. Reconcile or capture drift before modifying files.",
        );
      }

      // Consume explicit grant if supplied (or check that a valid grant exists for this plan).
      if (input.consumeGrantKey) {
        const grantClaimed = await deps.prisma.devPlanGrant.updateMany({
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
      } else {
        const activeGrant = await deps.prisma.devPlanGrant.findFirst({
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
            "No valid approval grant exists for this plan revision and workspace generation.",
          );
        }
        if (activeGrant.status === "granted") {
          await deps.prisma.devPlanGrant.update({
            where: { id: activeGrant.id },
            data: { status: "consumed", consumedAt: new Date() },
          });
        }
      }

      // Record in-flight operation intent before writing so crashes leave detectable interruption state.
      await deps.prisma.devTask.update({
        where: { id: task.id },
        data: { activeOperationKey: input.operationKey },
      });

      const writeScope = parsePlanStringList(plan.id, "writeScope", plan.writeScope);
      let candidate: Awaited<ReturnType<typeof deps.prisma.devTaskCandidate.create>>;
      try {
        applyWorkspaceFileEdit({
          worktreePath,
          relativePath: input.path,
          writeScope,
          content: input.content,
          deleteFile: input.deleteFile,
          extraSecrets: input.extraSecrets,
        });
        const snapshot = await captureWorkspaceSnapshot({
          worktreePath,
          baseCommit: task.baseCommit,
          extraSecrets: input.extraSecrets,
        });
        candidate = await deps.prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${task.id} FOR UPDATE`;
          const lastCandidate = await tx.devTaskCandidate.findFirst({
            where: { taskId: task.id },
            orderBy: { sequence: "desc" },
            select: { sequence: true },
          });
          const nextSequence = (lastCandidate?.sequence ?? 0) + 1;
          const created = await tx.devTaskCandidate.create({
            data: {
              spaceId: task.spaceId,
              taskId: task.id,
              ownerUserId: task.ownerUserId,
              sequence: nextSequence,
              workspaceGeneration: task.workspaceGeneration,
              planVersion: plan.version,
              baseCommit: task.baseCommit,
              treeDigest: snapshot.treeDigest,
              patchText: snapshot.patchText,
              changedFiles: snapshot.changedFiles,
              summary:
                input.summary?.trim() ||
                `${input.deleteFile ? "Deleted" : "Updated"} ${input.path}`,
              operationKey: input.operationKey,
            },
          });
          await tx.devTask.update({
            where: { id: task.id },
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
      } catch (error) {
        // Clear activeOperationKey only if disk still matches expectedDigest; otherwise leave interrupted!
        const postErrorSnapshot = await bestEffort(
          "snapshot workspace after failed edit",
          captureWorkspaceSnapshot({
            worktreePath,
            baseCommit: task.baseCommit,
            extraSecrets: input.extraSecrets,
          }),
        );
        const unchanged = postErrorSnapshot?.treeDigest === expectedDigest;
        await deps.prisma.devTask.update({
          where: { id: task.id },
          data: unchanged
            ? { activeOperationKey: null }
            : {
                status: "interrupted",
                interruptionReason:
                  error instanceof Error ? error.message : "Workspace edit was interrupted.",
              },
        });
        throw error;
      }

      await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
      return mapCandidate(candidate);
    },
  );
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
  const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId);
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

export async function runDevTaskCheck(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    taskId: string;
    candidateId: string;
    checkName: string;
    operationKey: string;
    extraSecrets?: readonly string[];
  },
): Promise<DevTaskCheck> {
  await assertAuthorizedDevTask(deps.prisma, actor, input.taskId);
  const existing = await deps.prisma.devTaskCheck.findUnique({
    where: { taskId_operationKey: { taskId: input.taskId, operationKey: input.operationKey } },
  });
  if (existing) return mapCheck(existing);

  return withLease(
    deps.prisma,
    taskWriterLeaseKey(input.taskId),
    { ttlMs: TASK_WRITER_LEASE_TTL_MS },
    async (lease) => {
      const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId);
      const replay = await deps.prisma.devTaskCheck.findUnique({
        where: { taskId_operationKey: { taskId: task.id, operationKey: input.operationKey } },
      });
      if (replay) return mapCheck(replay);

      if (task.activeCandidateId !== input.candidateId) {
        throw new ClientError(
          "CONFLICT",
          "Checks must target the active candidate. Re-run against the latest revision.",
        );
      }
      const candidate = await deps.prisma.devTaskCandidate.findFirst({
        where: { id: input.candidateId, taskId: task.id, spaceId: actor.spaceId },
      });
      if (!candidate) throw new IsolationError();

      const projectChecks = parseProjectCheckCommands(task.project.id, task.project.checkCommands);
      const checkCommand = projectChecks.find((check) => check.name === input.checkName);
      if (!checkCommand) {
        throw new ClientError(
          "BAD_REQUEST",
          `Check "${input.checkName}" is not configured on project "${task.project.name}".`,
        );
      }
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
      if (liveSnapshot.treeDigest !== candidate.treeDigest) {
        await deps.prisma.devTask.update({
          where: { id: task.id },
          data: {
            status: "drifted",
            interruptionReason:
              "Workspace files changed since the active candidate was captured. Reconcile before running checks.",
            lastReconciledAt: new Date(),
          },
        });
        throw new ClientError(
          "CONFLICT",
          "Workspace drift detected; cannot bind check receipt to a drifted working tree.",
        );
      }

      const checkRow = await deps.prisma.devTaskCheck.create({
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
      const result = await runNamedProjectCheck({
        worktreePath: task.workspacePath,
        checkCommand,
        extraSecrets: input.extraSecrets,
        signal: lease.signal,
      });
      const settled = await deps.prisma.devTaskCheck.update({
        where: { id: checkRow.id },
        data: {
          status: result.status,
          exitCode: result.exitCode,
          output: result.output,
          commandSummary: result.commandSummary,
          startedAt: result.startedAt,
          finishedAt: result.finishedAt,
        },
      });
      // Re-verify tree did not drift during check execution before marking verified.
      const postSnapshot = await captureWorkspaceSnapshot({
        worktreePath: task.workspacePath,
        baseCommit: task.baseCommit,
        extraSecrets: input.extraSecrets,
      });
      if (postSnapshot.treeDigest !== candidate.treeDigest) {
        await deps.prisma.devTask.update({
          where: { id: task.id },
          data: {
            status: "drifted",
            interruptionReason:
              "Workspace files changed while the check was running. Capture drift before relying on results.",
            lastReconciledAt: new Date(),
          },
        });
      } else if (result.status === "passed") {
        await deps.prisma.devTask.update({
          where: { id: task.id },
          data: { status: "verified", lastReconciledAt: new Date(), version: { increment: 1 } },
        });
      }
      await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
      return mapCheck(settled);
    },
  );
}

export async function listDevTaskChecks(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: { taskId: string; candidateId?: string },
): Promise<DevTaskCheck[]> {
  const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
    includeArchived: true,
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
  });
  const rows = await deps.prisma.devTaskCandidate.findMany({
    where: { taskId: task.id },
    orderBy: { sequence: "desc" },
  });
  return rows.map(mapCandidate);
}
