import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
import type { Prisma } from "@rakazo/db";
import {
  assertLeaseHeld,
  canViewBot,
  heldLeases,
  IsolationError,
  isUniqueViolation,
} from "@rakazo/db";
import * as z from "zod";
import {
  captureWorkspaceSnapshot,
  cleanBaseTreeDigest,
  ensureTaskWorktree,
  resolveBaseCommit,
  taskStateDirectory,
} from "./workspace-git.js";
import { resolveAuthorizedRepository } from "./workspace-security.js";
import type { DevWorkspaceDeps, WorkspaceActor } from "./workspace-service-shared.js";
import {
  assertAuthorizedDevTask,
  assertSpaceWorkspaceAccess,
  captureBotPinnedSkills,
  invalidatePendingTaskGrants,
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
  taskWriterLeaseKey,
  withTaskWriterLease,
  workspaceRequestId,
} from "./workspace-service-shared.js";

const RecoveryReceiptSchema = z.object({
  operationKey: z.string(),
  action: z.enum(["capture_drift", "reset_to_base", "clear_interruption"]),
  fromGeneration: z.number().int().positive(),
  toGeneration: z.number().int().positive(),
  completedAt: z.string(),
});

const RecoveryReceiptsFileSchema = z.record(z.string(), RecoveryReceiptSchema);

type RecoveryReceipt = z.infer<typeof RecoveryReceiptSchema>;

function recoveryReceiptsPath(stateDir: string, spaceId: string, taskId: string): string {
  return path.join(taskStateDirectory(stateDir, spaceId, taskId), ".recovery-ops.json");
}

function readRecoveryReceipts(
  stateDir: string,
  spaceId: string,
  taskId: string,
): Record<string, RecoveryReceipt> {
  const filePath = recoveryReceiptsPath(stateDir, spaceId, taskId);
  if (!existsSync(filePath)) return {};
  try {
    const parsed = RecoveryReceiptsFileSchema.safeParse(JSON.parse(readFileSync(filePath, "utf8")));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function writeRecoveryReceipt(
  stateDir: string,
  spaceId: string,
  taskId: string,
  receipt: RecoveryReceipt,
): void {
  const filePath = recoveryReceiptsPath(stateDir, spaceId, taskId);
  const existing = readRecoveryReceipts(stateDir, spaceId, taskId);
  existing[receipt.operationKey] = receipt;
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tempPath, JSON.stringify(existing, null, 2), "utf8");
  renameSync(tempPath, filePath);
}

function computeReconciledTaskStatus(input: {
  currentStatus: string;
  interrupted: boolean;
  driftDetected: boolean;
  hasActiveCandidate: boolean;
  hasApprovedPlan: boolean;
}): string {
  if (input.interrupted) return "interrupted";
  if (input.driftDetected) return "drifted";
  if (input.currentStatus === "drifted") {
    if (input.hasActiveCandidate) return "review";
    if (input.hasApprovedPlan) return "ready";
    return "planning";
  }
  return input.currentStatus;
}

function computeStatusAfterClearingInterruption(input: {
  driftDetected: boolean;
  hasActiveCandidate: boolean;
  hasApprovedPlan: boolean;
}): string {
  if (input.driftDetected) return "drifted";
  if (input.hasActiveCandidate) return "review";
  if (input.hasApprovedPlan) return "ready";
  return "planning";
}

async function reconcileOrphanedRunningChecks(
  prisma: Prisma.TransactionClient,
  taskId: string,
  ownsLease = false,
): Promise<void> {
  const orphaned = await prisma.devTaskCheck.findMany({
    where: { taskId, status: "running" },
    select: { id: true, output: true },
  });
  if (orphaned.length === 0) return;
  const leaseKey = taskWriterLeaseKey(taskId);
  if (!ownsLease && (await heldLeases(prisma, [leaseKey])).has(leaseKey)) return;
  const now = new Date();
  for (const check of orphaned) {
    const nextOutput = check.output.trim()
      ? `${check.output.trim()}\n[Check interrupted before completion]`
      : "Check was interrupted before completion.";
    await prisma.devTaskCheck.updateMany({
      where: { id: check.id, status: "running" },
      data: {
        status: "interrupted",
        finishedAt: now,
        output: nextOutput,
      },
    });
  }
}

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

  const activeCandidateIds = rows
    .map((row) => row.activeCandidateId)
    .filter((id): id is string => Boolean(id));
  const [activeCandidates, activeChecks] =
    activeCandidateIds.length > 0
      ? await Promise.all([
          deps.prisma.devTaskCandidate.findMany({
            where: { id: { in: activeCandidateIds }, spaceId: actor.spaceId },
            select: { id: true, changedFiles: true },
          }),
          deps.prisma.devTaskCheck.findMany({
            where: { candidateId: { in: activeCandidateIds }, spaceId: actor.spaceId },
            orderBy: { createdAt: "desc" },
            select: { candidateId: true, status: true },
          }),
        ])
      : [[], []];

  const candidateById = new Map(activeCandidates.map((candidate) => [candidate.id, candidate]));
  const latestCheckByCandidateId = new Map<string, { candidateId: string; status: string }>();
  for (const check of activeChecks) {
    if (!latestCheckByCandidateId.has(check.candidateId)) {
      latestCheckByCandidateId.set(check.candidateId, check);
    }
  }

  const summaries: DevTaskSummary[] = [];
  for (const row of rows) {
    if (!input.includeArchived && row.bot.archivedAt) continue;
    if (!(await canViewBot(deps.prisma, actor, row.botId))) continue;
    const activeCandidate = row.activeCandidateId
      ? (candidateById.get(row.activeCandidateId) ?? null)
      : null;
    const latestCheck = activeCandidate
      ? (latestCheckByCandidateId.get(activeCandidate.id) ?? null)
      : null;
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
      changedFileCount: activeCandidate
        ? parseCandidateFiles(activeCandidate.id, activeCandidate.changedFiles).length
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
  const task = await assertAuthorizedDevTask(deps.prisma, actor, taskId, {
    includeArchived: true,
    authorizedRoots: deps.config.authorizedRoots,
  });
  const activeLeases = await heldLeases(deps.prisma, [taskWriterLeaseKey(task.id)]);
  const writerLeaseHeld = activeLeases.has(taskWriterLeaseKey(task.id));
  if (!writerLeaseHeld) {
    await reconcileOrphanedRunningChecks(deps.prisma, task.id);
  }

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
      driftDetected = !writerLeaseHeld && currentTreeDigest !== expectedTreeDigest;
    } catch {
      driftDetected = true;
    }
  }
  const interrupted = Boolean(
    (!writerLeaseHeld && task.activeOperationKey) || task.status === "interrupted",
  );
  const interruptionReason =
    (interrupted || driftDetected ? task.interruptionReason : null) ??
    (!writerLeaseHeld && task.activeOperationKey
      ? `Previous workspace operation (${task.activeOperationKey}) ended before completion. Reconcile before writing again.`
      : driftDetected
        ? "Workspace files changed outside recorded task edits. Capture drift or reset before continuing."
        : null);
  const reconciledAt = new Date();
  const nextStatus = computeReconciledTaskStatus({
    currentStatus: task.status,
    interrupted,
    driftDetected,
    hasActiveCandidate: Boolean(activeCandidate),
    hasApprovedPlan: Boolean(task.approvedPlanVersion),
  });
  if (
    !writerLeaseHeld &&
    (nextStatus !== task.status ||
      interruptionReason !== task.interruptionReason ||
      !task.lastReconciledAt)
  ) {
    await deps.prisma.devTask.updateMany({
      where: {
        id: task.id,
        version: task.version,
        activeOperationKey: task.activeOperationKey,
        status: task.status,
      },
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
  const task = await assertAuthorizedDevTask(deps.prisma, actor, taskId, {
    includeArchived: true,
    authorizedRoots: deps.config.authorizedRoots,
  });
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
  const activeCandidate = freshTask.activeCandidateId
    ? (mappedCandidates.find((candidate) => candidate.id === freshTask.activeCandidateId) ?? null)
    : null;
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
  const explicitBaseRef = input.baseRef?.trim();
  const baseRef = explicitBaseRef || project.defaultBaseRef;
  const baseCommit = explicitBaseRef
    ? await resolveBaseCommit(repo.canonicalPath, explicitBaseRef)
    : await resolveBaseCommit(repo.canonicalPath, project.defaultBaseCommit);
  const pinnedSkills = await captureBotPinnedSkills(deps.prisma, actor, bot.id);

  const created = await deps.prisma
    .$transaction(async (tx) => {
      const thread = await tx.thread.create({
        data: {
          spaceId: actor.spaceId,
          userId: actor.userId,
          devTaskBotId: bot.id,
          memberUserId: actor.userId,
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
  const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
    authorizedRoots: deps.config.authorizedRoots,
  });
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
  const task = await assertAuthorizedDevTask(deps.prisma, actor, taskId, {
    includeArchived: true,
    authorizedRoots: deps.config.authorizedRoots,
  });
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
      await invalidatePendingTaskGrants(tx, task.id, "Task archived.");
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
  await withTaskWriterLease(deps, input.taskId, async (lease) => {
    const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId, {
      authorizedRoots: deps.config.authorizedRoots,
    });
    const repo = await resolveAuthorizedRepository(
      deps.config.authorizedRoots,
      task.project.repositoryKey,
    );
    const receipts = readRecoveryReceipts(deps.config.stateDir, task.spaceId, task.id);
    const existingReceipt = receipts[input.operationKey];
    if (existingReceipt && existingReceipt.action !== input.action) {
      throw new ClientError(
        "CONFLICT",
        "Recovery operationKey was already used for a different recovery action.",
      );
    }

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
          await assertLeaseHeld(tx, lease);
          await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${task.id} FOR UPDATE`;
          await reconcileOrphanedRunningChecks(tx, task.id, true);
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
        writeRecoveryReceipt(deps.config.stateDir, task.spaceId, task.id, {
          operationKey: input.operationKey,
          action: "capture_drift",
          fromGeneration: task.workspaceGeneration,
          toGeneration: task.workspaceGeneration,
          completedAt: new Date().toISOString(),
        });
      }
    } else if (input.action === "reset_to_base") {
      const existingCandidateWithKey = await deps.prisma.devTaskCandidate.findUnique({
        where: { taskId_operationKey: { taskId: task.id, operationKey: input.operationKey } },
        select: { id: true },
      });
      if (existingCandidateWithKey) {
        throw new ClientError(
          "CONFLICT",
          "Recovery operationKey was already used for a workspace candidate operation.",
        );
      }
      if (existingReceipt && task.workspaceGeneration >= existingReceipt.toGeneration) {
        return;
      }
      const nextGeneration = existingReceipt?.toGeneration ?? task.workspaceGeneration + 1;
      const nextPath = await ensureTaskWorktree({
        stateDir: deps.config.stateDir,
        spaceId: task.spaceId,
        taskId: task.id,
        generation: nextGeneration,
        repoPath: repo.canonicalPath,
        baseCommit: task.baseCommit,
      });
      // Record the target generation before committing so a retry after crash cannot reset newer work.
      writeRecoveryReceipt(deps.config.stateDir, task.spaceId, task.id, {
        operationKey: input.operationKey,
        action: "reset_to_base",
        fromGeneration: task.workspaceGeneration,
        toGeneration: nextGeneration,
        completedAt: new Date().toISOString(),
      });
      await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${task.id} FOR UPDATE`;
        await invalidatePendingTaskGrants(
          tx,
          task.id,
          `Workspace reset to generation ${nextGeneration}.`,
        );
        await reconcileOrphanedRunningChecks(tx, task.id, true);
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
    } else if (input.action === "clear_interruption") {
      if (existingReceipt) return;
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
      const nextStatus = computeStatusAfterClearingInterruption({
        driftDetected: drifted,
        hasActiveCandidate: Boolean(activeCandidate),
        hasApprovedPlan: Boolean(task.approvedPlanVersion),
      });
      await deps.prisma.$transaction(async (tx) => {
        await assertLeaseHeld(tx, lease);
        await tx.$queryRaw`SELECT id FROM dev_tasks WHERE id = ${task.id} FOR UPDATE`;
        await reconcileOrphanedRunningChecks(tx, task.id, true);
        await tx.devTask.update({
          where: { id: task.id },
          data: {
            activeOperationKey: null,
            interruptionReason: drifted
              ? "Workspace files still differ from the last saved candidate. Capture drift or reset."
              : null,
            status: nextStatus,
            lastReconciledAt: new Date(),
            version: { increment: 1 },
          },
        });
      });
      writeRecoveryReceipt(deps.config.stateDir, task.spaceId, task.id, {
        operationKey: input.operationKey,
        action: "clear_interruption",
        fromGeneration: task.workspaceGeneration,
        toGeneration: task.workspaceGeneration,
        completedAt: new Date().toISOString(),
      });
    }
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return getDevTaskDetail(deps, actor, input.taskId);
}
