import { existsSync } from "node:fs";
import path from "node:path";
import type {
  DevRecoveryAction,
  DevTaskDetail,
  DevTaskSummary,
  DevWorkspaceReconciliation,
  TaskPreference,
} from "@rakazo/contracts";
import {
  DevCheckStatusSchema,
  DevExecutorKindSchema,
  DevTaskStatusSchema,
  resolveBotAvatarSet,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { canViewBot, IsolationError, isUniqueViolation, withLease } from "@rakazo/db";
import {
  captureWorkspaceSnapshot,
  cleanBaseTreeDigest,
  ensureTaskWorktree,
  removeTaskWorktree,
  resolveBaseCommit,
} from "./workspace-git.js";
import { resolveAuthorizedRepository } from "./workspace-security.js";
import type { DevWorkspaceDeps, WorkspaceActor } from "./workspace-service-shared.js";
import {
  assertAuthorizedDevTask,
  assertSpaceWorkspaceAccess,
  captureBotPinnedSkills,
  mapCandidate,
  mapCheck,
  mapFeedback,
  mapPlanGrant,
  mapPlanRevision,
  mapProject,
  parseCandidateFiles,
  parsePinnedSkills,
  parseTaskPreferences,
  resolveEffectiveModelForTask,
  TASK_WRITER_LEASE_TTL_MS,
  taskWriterLeaseKey,
  workspaceRequestId,
} from "./workspace-service-shared.js";

export async function listDevTasks(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: { projectId?: string; botId?: string; includeArchived?: boolean } = {},
): Promise<DevTaskSummary[]> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const rows = await deps.prisma.devTask.findMany({
    where: {
      spaceId: actor.spaceId,
      ownerUserId: actor.userId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.botId ? { botId: input.botId } : {}),
      ...(input.includeArchived ? {} : { archivedAt: null, project: { archivedAt: null } }),
    },
    include: {
      project: { select: { name: true } },
      bot: {
        select: {
          id: true,
          name: true,
          color: true,
          avatarSet: true,
          modelProvider: true,
          modelId: true,
          archivedAt: true,
        },
      },
      candidates: {
        orderBy: { sequence: "desc" },
        take: 1,
        select: { id: true, changedFiles: true },
      },
      checks: {
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { candidateId: true, status: true },
      },
      thread: {
        select: {
          runs: {
            where: { status: "waiting_input" },
            take: 1,
            select: { id: true },
          },
        },
      },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
  });
  const summaries: DevTaskSummary[] = [];
  for (const row of rows) {
    if (!input.includeArchived && row.bot.archivedAt) continue;
    if (!(await canViewBot(deps.prisma, actor, row.botId))) continue;
    const latestCandidate = row.candidates[0];
    const latestCheck =
      latestCandidate && row.checks[0]?.candidateId === latestCandidate.id ? row.checks[0] : null;
    summaries.push({
      id: row.id,
      spaceId: row.spaceId,
      projectId: row.projectId,
      projectName: row.project.name,
      ownerUserId: row.ownerUserId,
      botId: row.botId,
      bot: {
        id: row.bot.id,
        name: row.bot.name,
        color: row.bot.color,
        avatarSet: resolveBotAvatarSet(row.bot.avatarSet),
        modelProvider: row.bot.modelProvider,
        modelId: row.bot.modelId,
      },
      threadId: row.threadId,
      title: row.title,
      status: DevTaskStatusSchema.catch("planning").parse(row.status),
      executorKind: DevExecutorKindSchema.catch("native").parse(row.executorKind),
      baseRef: row.baseRef,
      baseCommit: row.baseCommit,
      workspaceGeneration: row.workspaceGeneration,
      version: row.version,
      activePlanVersion: row.activePlanVersion,
      approvedPlanVersion: row.approvedPlanVersion,
      approvedWorkspaceGeneration: row.approvedWorkspaceGeneration,
      activeCandidateId: row.activeCandidateId,
      modelProvider: row.modelProvider,
      modelId: row.modelId,
      thinkingLevel: row.thinkingLevel,
      interruptionReason: row.interruptionReason,
      hasPendingApproval: row.thread.runs.length > 0,
      latestCheckStatus: latestCheck
        ? DevCheckStatusSchema.catch("failed").parse(latestCheck.status)
        : null,
      changedFileCount: latestCandidate
        ? parseCandidateFiles(latestCandidate.id, latestCandidate.changedFiles).length
        : 0,
      archivedAt: row.archivedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });
  }
  return summaries;
}

export async function reconcileTaskWorkspace(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  taskId: string,
): Promise<DevWorkspaceReconciliation> {
  const task = await assertAuthorizedDevTask(deps.prisma, actor, taskId, { includeArchived: true });
  const activeCandidate = task.activeCandidateId
    ? await deps.prisma.devTaskCandidate.findFirst({
        where: { id: task.activeCandidateId, taskId: task.id },
      })
    : null;
  const expectedTreeDigest = activeCandidate?.treeDigest ?? cleanBaseTreeDigest(task.baseCommit);
  const workspaceExists = Boolean(
    task.workspacePath && existsSync(path.join(task.workspacePath, ".git")),
  );
  let currentTreeDigest: string | null = null;
  let driftDetected = false;
  if (workspaceExists && task.workspacePath) {
    try {
      const snapshot = await captureWorkspaceSnapshot({
        worktreePath: task.workspacePath,
        baseCommit: task.baseCommit,
      });
      currentTreeDigest = snapshot.treeDigest;
      driftDetected = currentTreeDigest !== expectedTreeDigest;
    } catch {
      driftDetected = true;
    }
  }
  const interrupted = Boolean(task.activeOperationKey || task.status === "interrupted");
  const interruptionReason =
    task.interruptionReason ??
    (task.activeOperationKey
      ? `Previous workspace operation (${task.activeOperationKey}) ended before completion. Reconcile before writing again.`
      : driftDetected
        ? "Workspace files changed outside recorded task edits. Capture drift or reset before continuing."
        : null);
  const reconciledAt = new Date();
  let nextStatus = task.status;
  if (interrupted) {
    nextStatus = "interrupted";
  } else if (driftDetected) {
    nextStatus = "drifted";
  } else if (task.status === "drifted") {
    nextStatus = activeCandidate ? "review" : task.approvedPlanVersion ? "ready" : "planning";
  }
  if (
    nextStatus !== task.status ||
    interruptionReason !== task.interruptionReason ||
    !task.lastReconciledAt
  ) {
    await deps.prisma.devTask.update({
      where: { id: task.id },
      data: {
        status: nextStatus,
        interruptionReason,
        lastReconciledAt: reconciledAt,
      },
    });
  }
  return {
    workspaceExists,
    driftDetected,
    interrupted,
    currentTreeDigest,
    expectedTreeDigest,
    interruptionReason,
    reconciledAt: reconciledAt.toISOString(),
  };
}

export async function getDevTaskDetail(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  taskId: string,
): Promise<DevTaskDetail> {
  const task = await assertAuthorizedDevTask(deps.prisma, actor, taskId, { includeArchived: true });
  const reconciliation = await reconcileTaskWorkspace(deps, actor, taskId);
  const [freshTask, plans, grants, candidates, feedback, checks, waitingRuns, effectiveModel] =
    await Promise.all([
      deps.prisma.devTask.findUniqueOrThrow({ where: { id: task.id } }),
      deps.prisma.devPlanRevision.findMany({
        where: { taskId: task.id },
        orderBy: { version: "desc" },
      }),
      deps.prisma.devPlanGrant.findMany({
        where: { taskId: task.id },
        orderBy: { grantedAt: "desc" },
        take: 20,
      }),
      deps.prisma.devTaskCandidate.findMany({
        where: { taskId: task.id },
        orderBy: { sequence: "desc" },
      }),
      deps.prisma.devTaskFeedback.findMany({
        where: { taskId: task.id },
        orderBy: { createdAt: "asc" },
      }),
      deps.prisma.devTaskCheck.findMany({
        where: { taskId: task.id },
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
      deps.prisma.run.count({
        where: { threadId: task.threadId, status: "waiting_input" },
      }),
      resolveEffectiveModelForTask(deps, task),
    ]);
  const mappedCandidates = candidates.map(mapCandidate);
  const activeCandidate =
    mappedCandidates.find((candidate) => candidate.id === freshTask.activeCandidateId) ??
    mappedCandidates[0] ??
    null;
  const mappedChecks = checks.map(mapCheck);
  const latestActiveCheck = activeCandidate
    ? (mappedChecks.find((check) => check.candidateId === activeCandidate.id) ?? null)
    : null;
  return {
    id: freshTask.id,
    spaceId: freshTask.spaceId,
    projectId: freshTask.projectId,
    projectName: task.project.name,
    ownerUserId: freshTask.ownerUserId,
    botId: freshTask.botId,
    bot: {
      id: task.bot.id,
      name: task.bot.name,
      color: task.bot.color,
      avatarSet: resolveBotAvatarSet(task.bot.avatarSet),
      modelProvider: task.bot.modelProvider,
      modelId: task.bot.modelId,
    },
    threadId: freshTask.threadId,
    title: freshTask.title,
    status: DevTaskStatusSchema.catch("planning").parse(freshTask.status),
    executorKind: DevExecutorKindSchema.catch("native").parse(freshTask.executorKind),
    baseRef: freshTask.baseRef,
    baseCommit: freshTask.baseCommit,
    workspaceGeneration: freshTask.workspaceGeneration,
    version: freshTask.version,
    activePlanVersion: freshTask.activePlanVersion,
    approvedPlanVersion: freshTask.approvedPlanVersion,
    approvedWorkspaceGeneration: freshTask.approvedWorkspaceGeneration,
    activeCandidateId: freshTask.activeCandidateId,
    modelProvider: freshTask.modelProvider,
    modelId: freshTask.modelId,
    thinkingLevel: freshTask.thinkingLevel,
    interruptionReason: freshTask.interruptionReason,
    hasPendingApproval: waitingRuns > 0,
    latestCheckStatus: latestActiveCheck?.status ?? null,
    changedFileCount: activeCandidate?.changedFiles.length ?? 0,
    archivedAt: freshTask.archivedAt?.toISOString() ?? null,
    createdAt: freshTask.createdAt.toISOString(),
    updatedAt: freshTask.updatedAt.toISOString(),
    project: mapProject(task.project),
    pinnedSkills: parsePinnedSkills(freshTask.id, freshTask.pinnedSkills),
    taskPreferences: parseTaskPreferences(freshTask.id, freshTask.taskPreferences),
    effectiveModel,
    plans: plans.map(mapPlanRevision),
    grants: grants.map(mapPlanGrant),
    candidates: mappedCandidates,
    activeCandidate,
    feedback: feedback.map(mapFeedback),
    checks: mappedChecks,
    reconciliation,
  };
}

export async function createDevTask(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    projectId: string;
    botId: string;
    title: string;
    clientNonce?: string;
    baseRef?: string;
    modelProvider?: string | null;
    modelId?: string | null;
    thinkingLevel?: string | null;
    taskPreferences?: TaskPreference[];
  },
): Promise<DevTaskDetail> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  if (Boolean(input.modelProvider) !== Boolean(input.modelId)) {
    throw new ClientError(
      "BAD_REQUEST",
      "Provide both modelProvider and modelId for a task model override.",
    );
  }
  const project = await deps.prisma.devProject.findFirst({
    where: { id: input.projectId, spaceId: actor.spaceId, archivedAt: null },
  });
  if (!project) throw new IsolationError();
  const repo = await resolveAuthorizedRepository(
    deps.config.authorizedRoots,
    project.repositoryKey,
  );
  const botAccessible = await canViewBot(deps.prisma, actor, input.botId);
  if (!botAccessible) throw new IsolationError();
  const bot = await deps.prisma.bot.findFirst({
    where: { id: input.botId, spaceId: actor.spaceId, archivedAt: null },
    select: { id: true },
  });
  if (!bot) throw new IsolationError();

  const requestId = workspaceRequestId(actor, "task", project.id, input.clientNonce);
  if (requestId) {
    const previous = await deps.prisma.devTask.findUnique({
      where: { id: requestId },
      select: { id: true },
    });
    if (previous) return getDevTaskDetail(deps, actor, previous.id);
  }
  const baseRef = input.baseRef?.trim() || project.defaultBaseRef;
  const baseCommit = await resolveBaseCommit(repo.canonicalPath, baseRef);
  const pinnedSkills = await captureBotPinnedSkills(deps.prisma, actor, bot.id);

  const created = await deps.prisma
    .$transaction(async (tx) => {
      const thread = await tx.thread.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          devTaskBotId: bot.id,
        },
        select: { id: true },
      });
      return tx.devTask.create({
        data: {
          spaceId: actor.spaceId,
          id: requestId,
          projectId: project.id,
          ownerUserId: actor.userId,
          botId: bot.id,
          threadId: thread.id,
          title: input.title.trim(),
          status: "planning",
          executorKind: "native",
          baseRef,
          baseCommit,
          workspaceGeneration: 1,
          version: 1,
          activePlanVersion: 0,
          modelProvider: input.modelProvider ?? null,
          modelId: input.modelId ?? null,
          thinkingLevel: input.thinkingLevel ?? null,
          pinnedSkills,
          taskPreferences: input.taskPreferences ?? [],
        },
        select: { id: true },
      });
    })
    .catch((error: unknown) => {
      if (requestId && isUniqueViolation(error)) return { id: requestId };
      throw error;
    });

  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return getDevTaskDetail(deps, actor, created.id);
}

export async function updateDevTask(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    taskId: string;
    title?: string;
    modelProvider?: string | null;
    modelId?: string | null;
    thinkingLevel?: string | null;
    taskPreferences?: TaskPreference[];
  },
): Promise<DevTaskDetail> {
  const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId);
  if (
    (input.modelProvider !== undefined || input.modelId !== undefined) &&
    Boolean(input.modelProvider) !== Boolean(input.modelId)
  ) {
    throw new ClientError("BAD_REQUEST", "Provide both modelProvider and modelId, or clear both.");
  }
  await deps.prisma.devTask.update({
    where: { id: task.id },
    data: {
      ...(input.title ? { title: input.title.trim() } : {}),
      ...(input.modelProvider !== undefined ? { modelProvider: input.modelProvider } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
      ...(input.taskPreferences !== undefined ? { taskPreferences: input.taskPreferences } : {}),
      version: { increment: 1 },
    },
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return getDevTaskDetail(deps, actor, task.id);
}

export async function archiveDevTask(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  taskId: string,
  archived = true,
): Promise<DevTaskSummary> {
  const task = await assertAuthorizedDevTask(deps.prisma, actor, taskId, { includeArchived: true });
  await deps.prisma.$transaction(async (tx) => {
    await tx.devTask.update({
      where: { id: task.id },
      data: {
        archivedAt: archived ? new Date() : null,
        status: archived ? "archived" : "planning",
        version: { increment: 1 },
      },
    });
    if (archived) {
      await tx.devPlanGrant.updateMany({
        where: { taskId: task.id, status: "granted" },
        data: {
          status: "invalidated",
          invalidatedAt: new Date(),
          invalidationReason: "Task archived.",
        },
      });
    }
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  const all = await listDevTasks(deps, actor, { projectId: task.projectId, includeArchived: true });
  const found = all.find((item) => item.id === task.id);
  if (!found) throw new IsolationError();
  return found;
}

export async function recoverTaskWorkspace(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    taskId: string;
    action: DevRecoveryAction;
    operationKey: string;
  },
): Promise<DevTaskDetail> {
  await withLease(
    deps.prisma,
    taskWriterLeaseKey(input.taskId),
    { ttlMs: TASK_WRITER_LEASE_TTL_MS },
    async () => {
      const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId);
      const repo = await resolveAuthorizedRepository(
        deps.config.authorizedRoots,
        task.project.repositoryKey,
      );
      if (input.action === "capture_drift") {
        if (!task.workspacePath || !existsSync(path.join(task.workspacePath, ".git"))) {
          throw new ClientError("CONFLICT", "No materialized workspace exists to capture.");
        }
        const replay = await deps.prisma.devTaskCandidate.findUnique({
          where: { taskId_operationKey: { taskId: task.id, operationKey: input.operationKey } },
        });
        if (!replay) {
          const snapshot = await captureWorkspaceSnapshot({
            worktreePath: task.workspacePath,
            baseCommit: task.baseCommit,
          });
          await deps.prisma.$transaction(async (tx) => {
            await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${task.id} FOR UPDATE`;
            const last = await tx.devTaskCandidate.findFirst({
              where: { taskId: task.id },
              orderBy: { sequence: "desc" },
              select: { sequence: true },
            });
            const created = await tx.devTaskCandidate.create({
              data: {
                spaceId: task.spaceId,
                taskId: task.id,
                ownerUserId: task.ownerUserId,
                sequence: (last?.sequence ?? 0) + 1,
                workspaceGeneration: task.workspaceGeneration,
                planVersion: task.activePlanVersion,
                baseCommit: task.baseCommit,
                treeDigest: snapshot.treeDigest,
                patchText: snapshot.patchText,
                changedFiles: snapshot.changedFiles,
                summary: "Captured drifted workspace changes",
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
          });
        }
      } else if (input.action === "reset_to_base") {
        const oldPath = task.workspacePath;
        const nextGeneration = task.workspaceGeneration + 1;
        const nextPath = await ensureTaskWorktree({
          stateDir: deps.config.stateDir,
          spaceId: task.spaceId,
          taskId: task.id,
          generation: nextGeneration,
          repoPath: repo.canonicalPath,
          baseCommit: task.baseCommit,
        });
        await deps.prisma.$transaction(async (tx) => {
          await tx.devPlanGrant.updateMany({
            where: { taskId: task.id, status: "granted" },
            data: {
              status: "invalidated",
              invalidatedAt: new Date(),
              invalidationReason: `Workspace reset to generation ${nextGeneration}.`,
            },
          });
          await tx.devTask.update({
            where: { id: task.id },
            data: {
              workspacePath: nextPath,
              workspaceGeneration: nextGeneration,
              approvedPlanVersion: null,
              approvedWorkspaceGeneration: null,
              activeCandidateId: null,
              activeOperationKey: null,
              interruptionReason: null,
              status: "planning",
              lastReconciledAt: new Date(),
              version: { increment: 1 },
            },
          });
        });
        if (oldPath && oldPath !== nextPath) {
          await removeTaskWorktree(repo.canonicalPath, oldPath);
        }
      } else if (input.action === "clear_interruption") {
        // Only clears interruption if workspace matches expected candidate digest; preserves drift!
        const activeCandidate = task.activeCandidateId
          ? await deps.prisma.devTaskCandidate.findFirst({
              where: { id: task.activeCandidateId, taskId: task.id },
            })
          : null;
        const expectedDigest = activeCandidate?.treeDigest ?? cleanBaseTreeDigest(task.baseCommit);
        let drifted = false;
        if (task.workspacePath && existsSync(path.join(task.workspacePath, ".git"))) {
          const snap = await captureWorkspaceSnapshot({
            worktreePath: task.workspacePath,
            baseCommit: task.baseCommit,
          });
          drifted = snap.treeDigest !== expectedDigest;
        }
        await deps.prisma.devTask.update({
          where: { id: task.id },
          data: {
            activeOperationKey: null,
            interruptionReason: drifted
              ? "Workspace files still differ from the last saved candidate. Capture drift or reset."
              : null,
            status: drifted
              ? "drifted"
              : activeCandidate
                ? "review"
                : task.approvedPlanVersion
                  ? "ready"
                  : "planning",
            lastReconciledAt: new Date(),
            version: { increment: 1 },
          },
        });
      }
    },
  );
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return getDevTaskDetail(deps, actor, input.taskId);
}
