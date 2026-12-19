import { createHash } from "node:crypto";
import path from "node:path";
import type {
  Actor,
  DevCandidateFile,
  DevPlanGrant,
  DevPlanRevision,
  DevPlanStep,
  DevProject,
  DevTaskCandidate,
  DevTaskCheck,
  DevTaskDetail,
  DevTaskFeedback,
  PinnedTaskSkill,
  ProjectCheckCommand,
  ProjectPreference,
  TaskPreference,
} from "@rakazo/contracts";
import {
  DevCandidateFileSchema,
  DevCheckStatusSchema,
  DevFeedbackSideSchema,
  DevFeedbackStatusSchema,
  DevGrantStatusSchema,
  DevPlanStatusSchema,
  DevPlanStepSchema,
  PinnedTaskSkillSchema,
  ProjectCheckCommandSchema,
  ProjectPreferenceSchema,
  TaskPreferenceSchema,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { HeldLease, Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  canViewBot,
  IsolationError,
  LeaseHeldError,
  LeaseLostError,
  readJsonColumn,
  withLease,
} from "@rakazo/db";
import * as z from "zod";
import { resolveAuthorizedRepository } from "./workspace-security.js";

export type WorkspaceActor = Pick<Actor, "spaceId" | "userId">;

export interface DevWorkspaceConfig {
  authorizedRoots: readonly string[];
  stateDir: string;
  checkRunnerImage?: string;
  checkTimeoutMs?: number;
  leaseTtlMs?: number;
}

export interface DevWorkspaceDeps {
  prisma: PrismaClient;
  events?: Pick<ThreadEvents, "publishSpaceChange">;
  config: DevWorkspaceConfig;
  deploymentModel?: { provider: string; model: string } | null;
}

const StringArraySchema = z.array(z.string());
const CheckCommandsSchema = z.array(ProjectCheckCommandSchema);
const ProjectPreferencesSchema = z.array(ProjectPreferenceSchema);
const TaskPreferencesSchema = z.array(TaskPreferenceSchema);
const PinnedSkillsSchema = z.array(PinnedTaskSkillSchema);
const PlanStepsSchema = z.array(DevPlanStepSchema);
const CandidateFilesSchema = z.array(DevCandidateFileSchema);

const TASK_WRITER_LEASE_TTL_MS = 30_000;

export function taskWriterLeaseKey(taskId: string): string {
  return `dev-task-writer:${taskId}`;
}

export function workspaceStateDir(dataDir: string, override?: string): string {
  return path.resolve(override?.trim() || path.join(dataDir, "dev-workspaces"));
}

export async function withTaskWriterLease<T>(
  deps: DevWorkspaceDeps,
  taskId: string,
  work: (lease: HeldLease) => Promise<T>,
): Promise<T> {
  try {
    return await withLease(
      deps.prisma,
      taskWriterLeaseKey(taskId),
      { ttlMs: deps.config.leaseTtlMs ?? TASK_WRITER_LEASE_TTL_MS },
      work,
    );
  } catch (error) {
    if (error instanceof LeaseHeldError) {
      throw new ClientError(
        "CONFLICT",
        "Another workspace operation is already in progress for this task. Retry once it finishes.",
      );
    }
    if (error instanceof LeaseLostError) {
      throw new ClientError(
        "CONFLICT",
        "Workspace writer lease expired before the operation completed. Reconcile before retrying.",
      );
    }
    throw error;
  }
}

export function parseProjectCheckCommands(
  id: string,
  value: Prisma.JsonValue,
): ProjectCheckCommand[] {
  return readJsonColumn(
    CheckCommandsSchema,
    value,
    { table: "dev_projects", column: "checkCommands", id },
    { fallback: [] },
  );
}

export function parseProjectPreferences(id: string, value: Prisma.JsonValue): ProjectPreference[] {
  return readJsonColumn(
    ProjectPreferencesSchema,
    value,
    { table: "dev_projects", column: "preferences", id },
    { fallback: [] },
  );
}

export function parseTaskPreferences(id: string, value: Prisma.JsonValue): TaskPreference[] {
  return readJsonColumn(
    TaskPreferencesSchema,
    value,
    { table: "dev_tasks", column: "taskPreferences", id },
    { fallback: [] },
  );
}

export function parsePinnedSkills(id: string, value: Prisma.JsonValue): PinnedTaskSkill[] {
  return readJsonColumn(
    PinnedSkillsSchema,
    value,
    { table: "dev_tasks", column: "pinnedSkills", id },
    { fallback: [] },
  );
}

function parsePlanSteps(id: string, value: Prisma.JsonValue): DevPlanStep[] {
  return readJsonColumn(
    PlanStepsSchema,
    value,
    { table: "dev_plan_revisions", column: "planSteps", id },
    { fallback: [] },
  );
}

export function parsePlanStringList(
  id: string,
  column: "writeScope" | "namedChecks",
  value: Prisma.JsonValue,
): string[] {
  return readJsonColumn(
    StringArraySchema,
    value,
    { table: "dev_plan_revisions", column, id },
    { fallback: [] },
  );
}

export function parseCandidateFiles(id: string, value: Prisma.JsonValue): DevCandidateFile[] {
  return readJsonColumn(
    CandidateFilesSchema,
    value,
    { table: "dev_task_candidates", column: "changedFiles", id },
    { fallback: [] },
  );
}

export function workspaceRequestId(
  actor: WorkspaceActor,
  scope: "task" | "feedback",
  parentId: string,
  nonce?: string,
): string | undefined {
  if (!nonce) return undefined;
  return createHash("sha256")
    .update(JSON.stringify([actor.spaceId, actor.userId, scope, parentId, nonce]))
    .digest("hex");
}

export function mapProject(row: {
  id: string;
  spaceId: string;
  createdByUserId: string | null;
  name: string;
  repositoryKey: string;
  defaultBaseRef: string;
  defaultBaseCommit: string;
  checkCommands: Prisma.JsonValue;
  preferences: Prisma.JsonValue;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  _count?: { tasks: number };
}): DevProject {
  return {
    id: row.id,
    spaceId: row.spaceId,
    createdByUserId: row.createdByUserId,
    name: row.name,
    repositoryKey: row.repositoryKey,
    defaultBaseRef: row.defaultBaseRef,
    defaultBaseCommit: row.defaultBaseCommit,
    checkCommands: parseProjectCheckCommands(row.id, row.checkCommands),
    preferences: parseProjectPreferences(row.id, row.preferences),
    ...(row._count ? { taskCount: row._count.tasks } : {}),
    archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function mapPlanRevision(row: {
  id: string;
  taskId: string;
  version: number;
  workspaceGeneration: number;
  baseCommit: string;
  summary: string;
  planSteps: Prisma.JsonValue;
  writeScope: Prisma.JsonValue;
  namedChecks: Prisma.JsonValue;
  status: string;
  createdByActor: string;
  approvedByUserId: string | null;
  approvedAt: Date | null;
  createdAt: Date;
}): DevPlanRevision {
  return {
    id: row.id,
    taskId: row.taskId,
    version: row.version,
    workspaceGeneration: row.workspaceGeneration,
    baseCommit: row.baseCommit,
    summary: row.summary,
    planSteps: parsePlanSteps(row.id, row.planSteps),
    writeScope: parsePlanStringList(row.id, "writeScope", row.writeScope),
    namedChecks: parsePlanStringList(row.id, "namedChecks", row.namedChecks),
    status: DevPlanStatusSchema.catch("draft").parse(row.status),
    createdByActor: row.createdByActor === "bot" ? "bot" : "user",
    approvedByUserId: row.approvedByUserId,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function mapPlanGrant(row: {
  id: string;
  taskId: string;
  planRevisionId: string;
  planVersion: number;
  workspaceGeneration: number;
  operation: string;
  operationKey: string;
  status: string;
  grantedAt: Date;
  consumedAt: Date | null;
  invalidatedAt: Date | null;
  invalidationReason: string | null;
}): DevPlanGrant {
  return {
    id: row.id,
    taskId: row.taskId,
    planRevisionId: row.planRevisionId,
    planVersion: row.planVersion,
    workspaceGeneration: row.workspaceGeneration,
    operation: row.operation,
    operationKey: row.operationKey,
    status: DevGrantStatusSchema.catch("invalidated").parse(row.status),
    grantedAt: row.grantedAt.toISOString(),
    consumedAt: row.consumedAt?.toISOString() ?? null,
    invalidatedAt: row.invalidatedAt?.toISOString() ?? null,
    invalidationReason: row.invalidationReason,
  };
}

export function mapCandidate(row: {
  id: string;
  taskId: string;
  sequence: number;
  workspaceGeneration: number;
  planVersion: number;
  baseCommit: string;
  treeDigest: string;
  patchText: string;
  changedFiles: Prisma.JsonValue;
  summary: string | null;
  operationKey: string | null;
  artifactId: string | null;
  createdAt: Date;
}): DevTaskCandidate {
  return {
    id: row.id,
    taskId: row.taskId,
    sequence: row.sequence,
    workspaceGeneration: row.workspaceGeneration,
    planVersion: row.planVersion,
    baseCommit: row.baseCommit,
    treeDigest: row.treeDigest,
    patchText: row.patchText,
    changedFiles: parseCandidateFiles(row.id, row.changedFiles),
    summary: row.summary,
    operationKey: row.operationKey,
    artifactId: row.artifactId,
    createdAt: row.createdAt.toISOString(),
  };
}

export function mapFeedback(row: {
  id: string;
  taskId: string;
  candidateId: string;
  authorUserId: string;
  path: string;
  side: string;
  lineStart: number;
  lineEnd: number;
  selectedText: string;
  comment: string;
  threadMessageId: string | null;
  status: string;
  createdAt: Date;
}): DevTaskFeedback {
  return {
    id: row.id,
    taskId: row.taskId,
    candidateId: row.candidateId,
    authorUserId: row.authorUserId,
    path: row.path,
    side: DevFeedbackSideSchema.catch("add").parse(row.side),
    lineStart: row.lineStart,
    lineEnd: row.lineEnd,
    selectedText: row.selectedText,
    comment: row.comment,
    threadMessageId: row.threadMessageId,
    status: DevFeedbackStatusSchema.catch("open").parse(row.status),
    createdAt: row.createdAt.toISOString(),
  };
}

export function mapCheck(row: {
  id: string;
  taskId: string;
  candidateId: string;
  workspaceGeneration: number;
  checkName: string;
  commandSummary: string;
  operationKey: string;
  status: string;
  exitCode: number | null;
  output: string;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
}): DevTaskCheck {
  return {
    id: row.id,
    taskId: row.taskId,
    candidateId: row.candidateId,
    workspaceGeneration: row.workspaceGeneration,
    checkName: row.checkName,
    commandSummary: row.commandSummary,
    operationKey: row.operationKey,
    status: DevCheckStatusSchema.catch("failed").parse(row.status),
    exitCode: row.exitCode,
    output: row.output,
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export type DevPlanOperation = "workspace.write" | "workspace.check";

const PLAN_OPERATION_MESSAGES: Record<
  DevPlanOperation,
  {
    interrupted: string;
    unapprovedPlan: string;
    stalePlanRevision: string;
    missingGrant: string;
    invalidConsumeGrant: string;
  }
> = {
  "workspace.write": {
    interrupted:
      "This task was interrupted mid-operation. Reconcile or recover the workspace before editing.",
    unapprovedPlan:
      "An approved current plan matching this workspace generation is required before editing files.",
    stalePlanRevision: "The referenced plan revision is no longer approved.",
    missingGrant:
      "No valid write approval grant exists for this plan revision and workspace generation.",
    invalidConsumeGrant: "Approval grant is missing, already consumed, or invalidated.",
  },
  "workspace.check": {
    interrupted:
      "This task was interrupted mid-operation. Reconcile or recover the workspace before running checks.",
    unapprovedPlan:
      "An approved current plan matching this workspace generation is required before running checks.",
    stalePlanRevision: "The current plan revision is no longer approved.",
    missingGrant: "Approve checks for this plan before running them.",
    invalidConsumeGrant: "Check approval grant is missing, already consumed, or invalidated.",
  },
};

async function claimPlanOperationGrant(
  tx: Pick<PrismaClient | Prisma.TransactionClient, "devPlanGrant">,
  input: {
    taskId: string;
    actorUserId: string;
    planVersion: number;
    workspaceGeneration: number;
    operation: DevPlanOperation;
    consumeGrantKey?: string;
  },
): Promise<void> {
  const operationMessages = PLAN_OPERATION_MESSAGES[input.operation];
  if (input.consumeGrantKey) {
    const claimedGrants = await tx.devPlanGrant.updateMany({
      where: {
        taskId: input.taskId,
        operationKey: input.consumeGrantKey,
        actorUserId: input.actorUserId,
        planVersion: input.planVersion,
        workspaceGeneration: input.workspaceGeneration,
        operation: input.operation,
        status: "granted",
      },
      data: { status: "consumed", consumedAt: new Date() },
    });
    if (claimedGrants.count !== 1) {
      throw new ClientError("FORBIDDEN", operationMessages.invalidConsumeGrant);
    }
    return;
  }

  const activeGrant = await tx.devPlanGrant.findFirst({
    where: {
      taskId: input.taskId,
      actorUserId: input.actorUserId,
      planVersion: input.planVersion,
      workspaceGeneration: input.workspaceGeneration,
      operation: input.operation,
      status: { in: ["granted", "consumed"] },
    },
    select: { id: true, status: true },
  });
  if (!activeGrant) {
    throw new ClientError("FORBIDDEN", operationMessages.missingGrant);
  }
  if (activeGrant.status === "granted") {
    await tx.devPlanGrant.update({
      where: { id: activeGrant.id },
      data: { status: "consumed", consumedAt: new Date() },
    });
  }
}

export async function resolveApprovedPlanOperation(
  prisma: Pick<PrismaClient | Prisma.TransactionClient, "devPlanRevision">,
  input: {
    task: {
      id: string;
      status: string;
      activeOperationKey: string | null;
      workspaceGeneration: number;
      activePlanVersion: number;
      approvedPlanVersion: number | null;
      approvedWorkspaceGeneration: number | null;
    };
    actorUserId: string;
    operation: DevPlanOperation;
    requestedPlanVersion?: number;
    requestedWorkspaceGeneration?: number;
    consumeGrantKey?: string;
  },
) {
  const { task } = input;
  const operationMessages = PLAN_OPERATION_MESSAGES[input.operation];
  if (task.activeOperationKey || task.status === "interrupted") {
    throw new ClientError("CONFLICT", operationMessages.interrupted);
  }
  if (
    input.requestedWorkspaceGeneration !== undefined &&
    task.workspaceGeneration !== input.requestedWorkspaceGeneration
  ) {
    throw new ClientError(
      "CONFLICT",
      `Stale workspace generation ${input.requestedWorkspaceGeneration}; current generation is ${task.workspaceGeneration}.`,
    );
  }
  const targetPlanVersion = input.requestedPlanVersion ?? task.activePlanVersion;
  if (
    task.activePlanVersion <= 0 ||
    targetPlanVersion !== task.activePlanVersion ||
    task.approvedPlanVersion !== targetPlanVersion ||
    task.approvedWorkspaceGeneration !== task.workspaceGeneration
  ) {
    throw new ClientError("FORBIDDEN", operationMessages.unapprovedPlan);
  }
  const approvedPlan = await prisma.devPlanRevision.findUnique({
    where: { taskId_version: { taskId: task.id, version: targetPlanVersion } },
  });
  if (
    approvedPlan?.status !== "approved" ||
    approvedPlan.workspaceGeneration !== task.workspaceGeneration
  ) {
    throw new ClientError("FORBIDDEN", operationMessages.stalePlanRevision);
  }
  return {
    plan: approvedPlan,
    claimGrant: (tx: Pick<PrismaClient | Prisma.TransactionClient, "devPlanGrant">) =>
      claimPlanOperationGrant(tx, {
        taskId: task.id,
        actorUserId: input.actorUserId,
        planVersion: approvedPlan.version,
        workspaceGeneration: task.workspaceGeneration,
        operation: input.operation,
        consumeGrantKey: input.consumeGrantKey,
      }),
  };
}

export async function invalidatePendingTaskGrants(
  prisma: Pick<PrismaClient | Prisma.TransactionClient, "devPlanGrant">,
  taskId: string,
  reason: string,
): Promise<void> {
  await prisma.devPlanGrant.updateMany({
    where: { taskId, status: { in: ["granted", "consumed"] } },
    data: {
      status: "invalidated",
      invalidatedAt: new Date(),
      invalidationReason: reason,
    },
  });
}

export async function publishTaskCandidateSnapshot(
  tx: Pick<Prisma.TransactionClient, "devTaskCandidate" | "devTask">,
  input: {
    spaceId: string;
    taskId: string;
    ownerUserId: string;
    workspaceGeneration: number;
    planVersion: number;
    baseCommit: string;
    operationKey: string;
    summary: string;
    snapshot: {
      treeDigest: string;
      patchText: string;
      changedFiles: DevCandidateFile[];
    };
  },
) {
  const latestCandidate = await tx.devTaskCandidate.findFirst({
    where: { taskId: input.taskId },
    orderBy: { sequence: "desc" },
    select: { sequence: true },
  });
  const createdCandidate = await tx.devTaskCandidate.create({
    data: {
      spaceId: input.spaceId,
      taskId: input.taskId,
      ownerUserId: input.ownerUserId,
      sequence: (latestCandidate?.sequence ?? 0) + 1,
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

export async function assertSpaceWorkspaceAccess(
  prisma: PrismaClient,
  actor: WorkspaceActor,
): Promise<void> {
  const [membership, policy] = await Promise.all([
    prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
      select: { userId: true },
    }),
    prisma.spacePolicy.findUnique({
      where: { spaceId: actor.spaceId },
      select: { allowDevWorkspaces: true },
    }),
  ]);
  if (!membership) throw new IsolationError();
  if (!policy?.allowDevWorkspaces) {
    throw new ClientError("FORBIDDEN", "Development workspaces are disabled by this Space policy.");
  }
}

export async function assertAuthorizedDevTask(
  prisma: PrismaClient,
  actor: WorkspaceActor,
  taskId: string,
  options: { includeArchived?: boolean; authorizedRoots: readonly string[] },
) {
  await assertSpaceWorkspaceAccess(prisma, actor);
  const task = await prisma.devTask.findFirst({
    where: {
      id: taskId,
      spaceId: actor.spaceId,
      ownerUserId: actor.userId,
      ...(options.includeArchived ? {} : { archivedAt: null, project: { archivedAt: null } }),
    },
    include: {
      project: true,
      bot: {
        select: {
          id: true,
          name: true,
          color: true,
          avatarSet: true,
          archivedAt: true,
          modelProvider: true,
          modelId: true,
        },
      },
    },
  });
  if (!task) throw new IsolationError();
  const botAccessible = await canViewBot(prisma, actor, task.botId);
  if (!botAccessible || task.bot.archivedAt) {
    await invalidatePendingTaskGrants(prisma, task.id, "Bot access revoked or bot archived.");
    throw new IsolationError();
  }
  if (task.executorKind !== "native") {
    throw new ClientError(
      "CONFLICT",
      `Task executor "${task.executorKind}" is not supported on the native execution path.`,
    );
  }
  try {
    const authorizedRepo = await resolveAuthorizedRepository(
      options.authorizedRoots,
      task.project.repositoryKey,
    );
    if (authorizedRepo.canonicalPath !== task.project.repositoryPath) {
      throw new ClientError(
        "FORBIDDEN",
        `Repository "${task.project.repositoryKey}" no longer resolves to its authorized path.`,
      );
    }
  } catch (error) {
    await invalidatePendingTaskGrants(
      prisma,
      task.id,
      "Repository root is no longer configured as authorized.",
    );
    throw error;
  }
  return task;
}

export async function resolveEffectiveModelForTask(
  deps: DevWorkspaceDeps,
  task: {
    spaceId: string;
    modelProvider: string | null;
    modelId: string | null;
    bot: { modelProvider: string | null; modelId: string | null };
  },
): Promise<DevTaskDetail["effectiveModel"]> {
  const policy = await deps.prisma.spacePolicy.findUnique({
    where: { spaceId: task.spaceId },
    select: { modelProvider: true, modelId: true },
  });
  if (policy?.modelProvider && policy.modelId) {
    return { provider: policy.modelProvider, modelId: policy.modelId, source: "space_policy" };
  }
  if (task.modelProvider && task.modelId) {
    return { provider: task.modelProvider, modelId: task.modelId, source: "task_override" };
  }
  if (task.bot.modelProvider && task.bot.modelId) {
    return { provider: task.bot.modelProvider, modelId: task.bot.modelId, source: "bot_default" };
  }
  if (deps.deploymentModel?.provider && deps.deploymentModel.model) {
    return {
      provider: deps.deploymentModel.provider,
      modelId: deps.deploymentModel.model,
      source: "deployment_default",
    };
  }
  return { provider: null, modelId: null, source: "none" };
}

export async function captureBotPinnedSkills(
  prisma: PrismaClient,
  actor: WorkspaceActor,
  botId: string,
): Promise<PinnedTaskSkill[]> {
  const [taughtSkills, agentSkills] = await Promise.all([
    prisma.taughtSkill.findMany({
      where: {
        spaceId: actor.spaceId,
        botId,
        status: "saved",
        OR: [{ memberUserId: null }, { memberUserId: actor.userId }],
      },
      select: { name: true, goal: true, updatedAt: true, playbook: true },
      orderBy: { name: "asc" },
    }),
    prisma.agentSkill.findMany({
      where: {
        userId: actor.userId,
        OR: [
          { allSpaces: true },
          { spaceId: actor.spaceId },
          { availableIn: { some: { spaceId: actor.spaceId } } },
        ],
      },
      select: { name: true, updatedAt: true, content: true },
      orderBy: { name: "asc" },
    }),
  ]);
  const digest = (content: string, updatedAt: Date) =>
    createHash("sha256").update(`${updatedAt.toISOString()}:${content}`).digest("hex").slice(0, 16);
  return [
    ...taughtSkills.map((skill) => ({
      name: skill.name || skill.goal.slice(0, 80),
      source: "taught" as const,
      versionDigest: digest(JSON.stringify(skill.playbook), skill.updatedAt),
    })),
    ...agentSkills.map((skill) => ({
      name: skill.name,
      source: "agent" as const,
      versionDigest: digest(skill.content, skill.updatedAt),
    })),
  ];
}
