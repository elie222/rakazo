import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type {
  Actor,
  DevCandidateFile,
  DevFeedbackSide,
  DevPlanGrant,
  DevPlanRevision,
  DevPlanStep,
  DevProject,
  DevRecoveryAction,
  DevTaskCandidate,
  DevTaskCheck,
  DevTaskDetail,
  DevTaskFeedback,
  DevTaskSummary,
  DevWorkspaceCapabilities,
  DevWorkspaceReconciliation,
  PinnedTaskSkill,
  ProjectCheckCommand,
  ProjectPreference,
  TaskPreference,
} from "@rakazo/contracts";
import {
  DevCandidateFileSchema,
  DevCheckStatusSchema,
  DevExecutorKindSchema,
  DevFeedbackSideSchema,
  DevFeedbackStatusSchema,
  DevGrantStatusSchema,
  DevPlanStatusSchema,
  DevPlanStepSchema,
  DevTaskStatusSchema,
  PinnedTaskSkillSchema,
  ProjectCheckCommandSchema,
  ProjectPreferenceSchema,
  resolveBotAvatarSet,
  TaskPreferenceSchema,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  canViewBot,
  IsolationError,
  isUniqueViolation,
  readJsonColumn,
  withLease,
} from "@rakazo/db";
import * as z from "zod";
import { runNamedProjectCheck } from "./workspace-checks.js";
import {
  applyWorkspaceFileEdit,
  captureWorkspaceSnapshot,
  cleanBaseTreeDigest,
  ensureTaskWorktree,
  removeTaskWorktree,
  resolveBaseCommit,
  verifyLineFeedbackAnchor,
} from "./workspace-git.js";
import {
  listAuthorizedRepositories,
  resolveAuthorizedRepository,
  validateProjectCheckCommand,
} from "./workspace-security.js";

export type WorkspaceActor = Pick<Actor, "spaceId" | "userId">;

export interface DevWorkspaceConfig {
  authorizedRoots: readonly string[];
  stateDir: string;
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

function taskWriterLeaseKey(taskId: string): string {
  return `dev-task-writer:${taskId}`;
}

export function workspaceStateDir(dataDir: string, override?: string): string {
  return path.resolve(override?.trim() || path.join(dataDir, "dev-workspaces"));
}

function parseProjectCheckCommands(id: string, value: Prisma.JsonValue): ProjectCheckCommand[] {
  return readJsonColumn(
    CheckCommandsSchema,
    value,
    { table: "dev_projects", column: "checkCommands", id },
    { fallback: [] },
  );
}

function parseProjectPreferences(id: string, value: Prisma.JsonValue): ProjectPreference[] {
  return readJsonColumn(
    ProjectPreferencesSchema,
    value,
    { table: "dev_projects", column: "preferences", id },
    { fallback: [] },
  );
}

function parseTaskPreferences(id: string, value: Prisma.JsonValue): TaskPreference[] {
  return readJsonColumn(
    TaskPreferencesSchema,
    value,
    { table: "dev_tasks", column: "taskPreferences", id },
    { fallback: [] },
  );
}

function parsePinnedSkills(id: string, value: Prisma.JsonValue): PinnedTaskSkill[] {
  return readJsonColumn(
    PinnedSkillsSchema,
    value,
    { table: "dev_tasks", column: "pinnedSkills", id },
    { fallback: [] },
  );
}

export function parsePlanSteps(id: string, value: Prisma.JsonValue): DevPlanStep[] {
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

function mapProject(row: {
  id: string;
  spaceId: string;
  createdByUserId: string;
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

function mapPlanGrant(row: {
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

function mapFeedback(row: {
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

function mapCheck(row: {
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

async function assertSpaceWorkspaceAccess(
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
  if (policy && !policy.allowDevWorkspaces) {
    throw new ClientError("FORBIDDEN", "Development workspaces are disabled by this Space policy.");
  }
}

export async function assertAuthorizedDevTask(
  prisma: PrismaClient,
  actor: WorkspaceActor,
  taskId: string,
  options: { includeArchived?: boolean } = {},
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
  if (!botAccessible || (!options.includeArchived && task.bot.archivedAt)) {
    // Revoked bot access invalidates pending grants for safety.
    await prisma.devPlanGrant.updateMany({
      where: { taskId: task.id, status: "granted" },
      data: {
        status: "invalidated",
        invalidatedAt: new Date(),
        invalidationReason: "Bot access revoked or bot archived.",
      },
    });
    throw new IsolationError();
  }
  if (task.executorKind !== "native") {
    throw new ClientError(
      "CONFLICT",
      `Task executor "${task.executorKind}" is not supported on the native execution path.`,
    );
  }
  return task;
}

export async function getDevWorkspaceCapabilities(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
): Promise<DevWorkspaceCapabilities> {
  const [membership, policy] = await Promise.all([
    deps.prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId: actor.spaceId, userId: actor.userId } },
      select: { userId: true },
    }),
    deps.prisma.spacePolicy.findUnique({
      where: { spaceId: actor.spaceId },
      select: { allowDevWorkspaces: true },
    }),
  ]);
  if (!membership) throw new IsolationError();
  const spaceAllowed = policy ? policy.allowDevWorkspaces : true;
  const authorized = spaceAllowed
    ? await listAuthorizedRepositories(deps.config.authorizedRoots)
    : [];
  return {
    enabled: spaceAllowed,
    spaceAllowed,
    workspaceConfigured: deps.config.authorizedRoots.length > 0,
    authorizedRepositories: authorized.map(({ canonicalPath: _hidden, ...repo }) => repo),
  };
}

export async function listDevProjects(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  options: { includeArchived?: boolean } = {},
): Promise<DevProject[]> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const rows = await deps.prisma.devProject.findMany({
    where: {
      spaceId: actor.spaceId,
      ...(options.includeArchived ? {} : { archivedAt: null }),
    },
    include: {
      _count: {
        select: {
          tasks: {
            where: { ownerUserId: actor.userId, archivedAt: null },
          },
        },
      },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
  });
  return rows.map(mapProject);
}

export async function getDevProject(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  projectId: string,
): Promise<DevProject> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const row = await deps.prisma.devProject.findFirst({
    where: { id: projectId, spaceId: actor.spaceId },
    include: {
      _count: {
        select: {
          tasks: {
            where: { ownerUserId: actor.userId, archivedAt: null },
          },
        },
      },
    },
  });
  if (!row) throw new IsolationError();
  return mapProject(row);
}

export async function createDevProject(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    name: string;
    repositoryKey: string;
    defaultBaseRef?: string;
    checkCommands?: ProjectCheckCommand[];
  },
): Promise<DevProject> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const repo = await resolveAuthorizedRepository(deps.config.authorizedRoots, input.repositoryKey);
  const baseRef = input.defaultBaseRef?.trim() || repo.defaultBaseRef;
  const baseCommit = await resolveBaseCommit(repo.canonicalPath, baseRef);
  const checkCommands = (input.checkCommands ?? repo.detectedChecks).map(
    validateProjectCheckCommand,
  );
  let created: Awaited<ReturnType<typeof deps.prisma.devProject.create>>;
  try {
    created = await deps.prisma.devProject.create({
      data: {
        spaceId: actor.spaceId,
        createdByUserId: actor.userId,
        name: input.name.trim(),
        repositoryKey: repo.repositoryKey,
        repositoryPath: repo.canonicalPath,
        defaultBaseRef: baseRef,
        defaultBaseCommit: baseCommit,
        checkCommands,
        preferences: [],
      },
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      const existing = await deps.prisma.devProject.findUnique({
        where: {
          spaceId_repositoryKey: { spaceId: actor.spaceId, repositoryKey: repo.repositoryKey },
        },
      });
      if (existing) {
        created = await deps.prisma.devProject.update({
          where: { id: existing.id },
          data: {
            name: input.name.trim(),
            repositoryPath: repo.canonicalPath,
            defaultBaseRef: baseRef,
            defaultBaseCommit: baseCommit,
            checkCommands,
            archivedAt: null,
          },
        });
      } else {
        throw error;
      }
    } else {
      throw error;
    }
  }
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return mapProject(created);
}

export async function updateDevProject(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: {
    projectId: string;
    name?: string;
    defaultBaseRef?: string;
    checkCommands?: ProjectCheckCommand[];
  },
): Promise<DevProject> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const existing = await deps.prisma.devProject.findFirst({
    where: { id: input.projectId, spaceId: actor.spaceId },
  });
  if (!existing) throw new IsolationError();
  const repo = await resolveAuthorizedRepository(
    deps.config.authorizedRoots,
    existing.repositoryKey,
  );
  const nextBaseRef = input.defaultBaseRef?.trim() || existing.defaultBaseRef;
  const nextBaseCommit = input.defaultBaseRef
    ? await resolveBaseCommit(repo.canonicalPath, nextBaseRef)
    : existing.defaultBaseCommit;
  const nextChecks = input.checkCommands
    ? input.checkCommands.map(validateProjectCheckCommand)
    : undefined;
  const updated = await deps.prisma.devProject.update({
    where: { id: existing.id },
    data: {
      ...(input.name ? { name: input.name.trim() } : {}),
      ...(input.defaultBaseRef
        ? { defaultBaseRef: nextBaseRef, defaultBaseCommit: nextBaseCommit }
        : {}),
      ...(nextChecks ? { checkCommands: nextChecks } : {}),
    },
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return mapProject(updated);
}

export async function promoteProjectPreference(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: { projectId: string; label: string; value: string; sourceTaskId?: string },
): Promise<DevProject> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const existing = await deps.prisma.devProject.findFirst({
    where: { id: input.projectId, spaceId: actor.spaceId, archivedAt: null },
  });
  if (!existing) throw new IsolationError();
  if (input.sourceTaskId) {
    const task = await assertAuthorizedDevTask(deps.prisma, actor, input.sourceTaskId);
    if (task.projectId !== existing.id) throw new IsolationError();
  }
  const current = parseProjectPreferences(existing.id, existing.preferences);
  const normalizedLabel = input.label.trim();
  const nextPreference: ProjectPreference = {
    id: `pref_${randomUUID().slice(0, 12)}`,
    label: normalizedLabel,
    value: input.value.trim(),
    ...(input.sourceTaskId ? { sourceTaskId: input.sourceTaskId } : {}),
    promotedByUserId: actor.userId,
    promotedAt: new Date().toISOString(),
  };
  const updatedPreferences = [
    ...current.filter((item) => item.label.toLowerCase() !== normalizedLabel.toLowerCase()),
    nextPreference,
  ];
  const updated = await deps.prisma.devProject.update({
    where: { id: existing.id },
    data: { preferences: updatedPreferences },
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return mapProject(updated);
}

export async function removeProjectPreference(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  input: { projectId: string; preferenceId: string },
): Promise<DevProject> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const existing = await deps.prisma.devProject.findFirst({
    where: { id: input.projectId, spaceId: actor.spaceId },
  });
  if (!existing) throw new IsolationError();
  const current = parseProjectPreferences(existing.id, existing.preferences);
  const updated = await deps.prisma.devProject.update({
    where: { id: existing.id },
    data: { preferences: current.filter((item) => item.id !== input.preferenceId) },
  });
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return mapProject(updated);
}

export async function archiveDevProject(
  deps: DevWorkspaceDeps,
  actor: WorkspaceActor,
  projectId: string,
  archived = true,
): Promise<DevProject> {
  await assertSpaceWorkspaceAccess(deps.prisma, actor);
  const existing = await deps.prisma.devProject.findFirst({
    where: { id: projectId, spaceId: actor.spaceId },
  });
  if (!existing) throw new IsolationError();
  const updated = await deps.prisma.devProject.update({
    where: { id: existing.id },
    data: { archivedAt: archived ? new Date() : null },
  });
  if (archived) {
    await deps.prisma.devPlanGrant.updateMany({
      where: { task: { projectId: existing.id }, status: "granted" },
      data: {
        status: "invalidated",
        invalidatedAt: new Date(),
        invalidationReason: "Project archived.",
      },
    });
  }
  await deps.events?.publishSpaceChange?.(actor.spaceId, "projects");
  return mapProject(updated);
}

async function resolveEffectiveModelForTask(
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

async function captureBotPinnedSkills(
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

  const baseRef = input.baseRef?.trim() || project.defaultBaseRef;
  const baseCommit = await resolveBaseCommit(repo.canonicalPath, baseRef);
  const pinnedSkills = await captureBotPinnedSkills(deps.prisma, actor, bot.id);

  const created = await deps.prisma.$transaction(async (tx) => {
    // Dedicated task thread owned via devTaskBotId so direct chat uniqueness stays intact.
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
        const postErrorSnapshot = await captureWorkspaceSnapshot({
          worktreePath,
          baseCommit: task.baseCommit,
          extraSecrets: input.extraSecrets,
        }).catch(() => null);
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
    threadMessageId?: string;
  },
): Promise<DevTaskFeedback> {
  const task = await assertAuthorizedDevTask(deps.prisma, actor, input.taskId);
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
  const created = await deps.prisma.devTaskFeedback.create({
    data: {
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
    },
  });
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
