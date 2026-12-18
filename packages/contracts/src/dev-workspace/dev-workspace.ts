import * as z from "zod";
import { BotAvatarSetSchema } from "../bots/bot-avatar.js";
import { Id } from "../ids.js";

export const DEV_TASK_STATUSES = [
  "planning",
  "ready",
  "running",
  "waiting_approval",
  "review",
  "verified",
  "interrupted",
  "drifted",
  "archived",
] as const;
export const DevTaskStatusSchema = z.enum(DEV_TASK_STATUSES);
export type DevTaskStatus = z.infer<typeof DevTaskStatusSchema>;

export const DEV_EXECUTOR_KINDS = ["native"] as const;
export const DevExecutorKindSchema = z.enum(DEV_EXECUTOR_KINDS);
export type DevExecutorKind = z.infer<typeof DevExecutorKindSchema>;

export const DEV_PLAN_STATUSES = ["draft", "approved", "superseded", "invalidated"] as const;
export const DevPlanStatusSchema = z.enum(DEV_PLAN_STATUSES);
export type DevPlanStatus = z.infer<typeof DevPlanStatusSchema>;

export const DEV_GRANT_STATUSES = ["granted", "consumed", "invalidated"] as const;
export const DevGrantStatusSchema = z.enum(DEV_GRANT_STATUSES);
export type DevGrantStatus = z.infer<typeof DevGrantStatusSchema>;

export const DEV_CHECK_STATUSES = ["queued", "running", "passed", "failed", "interrupted"] as const;
export const DevCheckStatusSchema = z.enum(DEV_CHECK_STATUSES);
export type DevCheckStatus = z.infer<typeof DevCheckStatusSchema>;

export const DEV_FEEDBACK_SIDES = ["add", "del", "context"] as const;
export const DevFeedbackSideSchema = z.enum(DEV_FEEDBACK_SIDES);
export type DevFeedbackSide = z.infer<typeof DevFeedbackSideSchema>;

export const DEV_FEEDBACK_STATUSES = ["open", "addressed", "stale"] as const;
export const DevFeedbackStatusSchema = z.enum(DEV_FEEDBACK_STATUSES);
export type DevFeedbackStatus = z.infer<typeof DevFeedbackStatusSchema>;

export const DEV_RECOVERY_ACTIONS = [
  "capture_drift",
  "reset_to_base",
  "clear_interruption",
] as const;
export const DevRecoveryActionSchema = z.enum(DEV_RECOVERY_ACTIONS);
export type DevRecoveryAction = z.infer<typeof DevRecoveryActionSchema>;

export const ProjectCheckCommandSchema = z.object({
  name: z.string().trim().min(1).max(80),
  command: z.string().trim().min(1).max(80),
  args: z.array(z.string().max(240)).max(32).default([]),
  cwd: z.string().trim().max(240).optional(),
});
export type ProjectCheckCommand = z.infer<typeof ProjectCheckCommandSchema>;

export const ProjectPreferenceSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().trim().min(1).max(120),
  value: z.string().trim().min(1).max(600),
  sourceTaskId: Id.optional(),
  promotedByUserId: Id,
  promotedAt: z.string(),
});
export type ProjectPreference = z.infer<typeof ProjectPreferenceSchema>;

export const TaskPreferenceSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().trim().min(1).max(120),
  value: z.string().trim().min(1).max(600),
});
export type TaskPreference = z.infer<typeof TaskPreferenceSchema>;

export const PinnedTaskSkillSchema = z.object({
  name: z.string().trim().min(1).max(120),
  source: z.enum(["agent", "taught"]),
  versionDigest: z.string().min(1).max(128),
});
export type PinnedTaskSkill = z.infer<typeof PinnedTaskSkillSchema>;

export const AuthorizedRepositorySchema = z.object({
  repositoryKey: z.string().min(1).max(200),
  displayName: z.string().min(1).max(160),
  defaultBaseRef: z.string().min(1).max(160),
  defaultBaseCommit: z.string().min(7).max(64),
  detectedChecks: z.array(ProjectCheckCommandSchema),
});
export type AuthorizedRepository = z.infer<typeof AuthorizedRepositorySchema>;

export const DevProjectSchema = z.object({
  id: Id,
  spaceId: Id,
  createdByUserId: Id,
  name: z.string(),
  repositoryKey: z.string(),
  defaultBaseRef: z.string(),
  defaultBaseCommit: z.string(),
  checkCommands: z.array(ProjectCheckCommandSchema),
  preferences: z.array(ProjectPreferenceSchema),
  taskCount: z.number().int().nonnegative().optional(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DevProject = z.infer<typeof DevProjectSchema>;

export const DevPlanStepSchema = z.object({
  id: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(200),
  detail: z.string().trim().max(1_000).optional(),
});
export type DevPlanStep = z.infer<typeof DevPlanStepSchema>;

export const DevPlanRevisionSchema = z.object({
  id: Id,
  taskId: Id,
  version: z.number().int().positive(),
  workspaceGeneration: z.number().int().positive(),
  baseCommit: z.string(),
  summary: z.string(),
  planSteps: z.array(DevPlanStepSchema),
  writeScope: z.array(z.string()),
  namedChecks: z.array(z.string()),
  status: DevPlanStatusSchema,
  createdByActor: z.enum(["user", "bot"]),
  approvedByUserId: Id.nullable(),
  approvedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type DevPlanRevision = z.infer<typeof DevPlanRevisionSchema>;

export const DevPlanGrantSchema = z.object({
  id: Id,
  taskId: Id,
  planRevisionId: Id,
  planVersion: z.number().int().positive(),
  workspaceGeneration: z.number().int().positive(),
  operation: z.string(),
  operationKey: z.string(),
  status: DevGrantStatusSchema,
  grantedAt: z.string(),
  consumedAt: z.string().nullable(),
  invalidatedAt: z.string().nullable(),
  invalidationReason: z.string().nullable(),
});
export type DevPlanGrant = z.infer<typeof DevPlanGrantSchema>;

export const DevCandidateFileSchema = z.object({
  path: z.string(),
  oldPath: z.string().optional(),
  status: z.enum(["added", "modified", "deleted", "renamed"]),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  patch: z.string(),
});
export type DevCandidateFile = z.infer<typeof DevCandidateFileSchema>;

export const DevTaskCandidateSchema = z.object({
  id: Id,
  taskId: Id,
  sequence: z.number().int().positive(),
  workspaceGeneration: z.number().int().positive(),
  planVersion: z.number().int().nonnegative(),
  baseCommit: z.string(),
  treeDigest: z.string(),
  patchText: z.string(),
  changedFiles: z.array(DevCandidateFileSchema),
  summary: z.string().nullable(),
  operationKey: z.string().nullable(),
  artifactId: Id.nullable(),
  createdAt: z.string(),
});
export type DevTaskCandidate = z.infer<typeof DevTaskCandidateSchema>;

export const DevTaskFeedbackSchema = z.object({
  id: Id,
  taskId: Id,
  candidateId: Id,
  authorUserId: Id,
  path: z.string(),
  side: DevFeedbackSideSchema,
  lineStart: z.number().int().positive(),
  lineEnd: z.number().int().positive(),
  selectedText: z.string(),
  comment: z.string(),
  threadMessageId: Id.nullable(),
  status: DevFeedbackStatusSchema,
  createdAt: z.string(),
});
export type DevTaskFeedback = z.infer<typeof DevTaskFeedbackSchema>;

export const DevTaskCheckSchema = z.object({
  id: Id,
  taskId: Id,
  candidateId: Id,
  workspaceGeneration: z.number().int().positive(),
  checkName: z.string(),
  commandSummary: z.string(),
  operationKey: z.string(),
  status: DevCheckStatusSchema,
  exitCode: z.number().int().nullable(),
  output: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type DevTaskCheck = z.infer<typeof DevTaskCheckSchema>;

export const DevTaskBotSummarySchema = z.object({
  id: Id,
  name: z.string(),
  color: z.string(),
  avatarSet: BotAvatarSetSchema,
  modelProvider: z.string().nullable(),
  modelId: z.string().nullable(),
});
export type DevTaskBotSummary = z.infer<typeof DevTaskBotSummarySchema>;

export const DevTaskSummarySchema = z.object({
  id: Id,
  spaceId: Id,
  projectId: Id,
  projectName: z.string(),
  ownerUserId: Id,
  botId: Id,
  bot: DevTaskBotSummarySchema,
  threadId: Id,
  title: z.string(),
  status: DevTaskStatusSchema,
  executorKind: DevExecutorKindSchema,
  baseRef: z.string(),
  baseCommit: z.string(),
  workspaceGeneration: z.number().int().positive(),
  version: z.number().int().positive(),
  activePlanVersion: z.number().int().nonnegative(),
  approvedPlanVersion: z.number().int().positive().nullable(),
  approvedWorkspaceGeneration: z.number().int().positive().nullable(),
  activeCandidateId: Id.nullable(),
  modelProvider: z.string().nullable(),
  modelId: z.string().nullable(),
  thinkingLevel: z.string().nullable(),
  interruptionReason: z.string().nullable(),
  hasPendingApproval: z.boolean(),
  latestCheckStatus: DevCheckStatusSchema.nullable(),
  changedFileCount: z.number().int().nonnegative(),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DevTaskSummary = z.infer<typeof DevTaskSummarySchema>;

export const DevWorkspaceReconciliationSchema = z.object({
  workspaceExists: z.boolean(),
  driftDetected: z.boolean(),
  interrupted: z.boolean(),
  currentTreeDigest: z.string().nullable(),
  expectedTreeDigest: z.string().nullable(),
  interruptionReason: z.string().nullable(),
  reconciledAt: z.string(),
});
export type DevWorkspaceReconciliation = z.infer<typeof DevWorkspaceReconciliationSchema>;

export const DevTaskDetailSchema = DevTaskSummarySchema.extend({
  project: DevProjectSchema,
  pinnedSkills: z.array(PinnedTaskSkillSchema),
  taskPreferences: z.array(TaskPreferenceSchema),
  effectiveModel: z.object({
    provider: z.string().nullable(),
    modelId: z.string().nullable(),
    source: z.enum(["task_override", "bot_default", "space_policy", "deployment_default", "none"]),
  }),
  plans: z.array(DevPlanRevisionSchema),
  grants: z.array(DevPlanGrantSchema),
  candidates: z.array(DevTaskCandidateSchema),
  activeCandidate: DevTaskCandidateSchema.nullable(),
  feedback: z.array(DevTaskFeedbackSchema),
  checks: z.array(DevTaskCheckSchema),
  reconciliation: DevWorkspaceReconciliationSchema,
});
export type DevTaskDetail = z.infer<typeof DevTaskDetailSchema>;

export const DevWorkspaceCapabilitiesSchema = z.object({
  enabled: z.boolean(),
  spaceAllowed: z.boolean(),
  workspaceConfigured: z.boolean(),
  authorizedRepositories: z.array(AuthorizedRepositorySchema),
});
export type DevWorkspaceCapabilities = z.infer<typeof DevWorkspaceCapabilitiesSchema>;
