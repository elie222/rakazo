import { BACKGROUND_HELPER_TRIGGER } from "@rakazo/core";
import * as z from "zod";
import { DEV_TASK_HELPER_WRITE_DISABLED_REASON } from "../../dev-workspace/dev-workspace.prompt.js";
import {
  WORKSPACE_DELETE_FILE_TOOL,
  WORKSPACE_LIST_FILES_TOOL,
  WORKSPACE_READ_DIFF_TOOL,
  WORKSPACE_READ_FILE_TOOL,
  WORKSPACE_RUN_CHECK_TOOL,
  WORKSPACE_SAVE_PLAN_TOOL,
  WORKSPACE_SEARCH_FILES_TOOL,
  WORKSPACE_STATUS_TOOL,
  WORKSPACE_WRITE_FILE_TOOL,
} from "../../dev-workspace/dev-workspace.tool-definition.js";
import {
  listWorkspaceFiles,
  readWorkspaceFile,
  searchWorkspaceFiles,
} from "../../dev-workspace/workspace-git.js";
import {
  applyApprovedTaskEdit,
  assertAuthorizedDevTask,
  getDevTaskDetail,
  runDevTaskCheck,
  saveDevPlanRevision,
  workspaceStateDir,
} from "../../dev-workspace/workspace-service.js";
import type { RunContext } from "../assembly/run-context.js";
import { argsError } from "../turn/tool-args.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";

const ListFilesArgsSchema = z.object({
  prefix: z.string().trim().max(260).optional(),
});

const ReadFileArgsSchema = z.object({
  path: z.string().trim().min(1).max(260),
  start_line: z.number().int().positive().optional(),
  end_line: z.number().int().positive().optional(),
});

const SearchFilesArgsSchema = z.object({
  query: z.string().trim().min(1).max(240),
  prefix: z.string().trim().max(260).optional(),
});

const ReadDiffArgsSchema = z.object({
  path: z.string().trim().max(260).optional(),
});

const SavePlanArgsSchema = z.object({
  summary: z.string().trim().min(1).max(4_000),
  steps: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(80),
        title: z.string().trim().min(1).max(200),
        detail: z.string().trim().max(1_000).optional(),
      }),
    )
    .min(1)
    .max(40),
  write_scope: z.array(z.string().trim().min(1).max(240)).max(64),
  named_checks: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
});

const WriteFileArgsSchema = z.object({
  path: z.string().trim().min(1).max(260),
  content: z.string().max(1_000_000),
  summary: z.string().trim().max(400).optional(),
});

const DeleteFileArgsSchema = z.object({
  path: z.string().trim().min(1).max(260),
  summary: z.string().trim().max(400).optional(),
});

const RunCheckArgsSchema = z.object({
  check_name: z.string().trim().min(1).max(80),
});

function workspaceDepsFromRun(ctx: RunContext) {
  const config = ctx.deps.devWorkspace ?? {
    authorizedRoots: [],
    stateDir: workspaceStateDir(ctx.deps.dataDir ?? process.cwd()),
  };
  return {
    prisma: ctx.deps.prisma,
    events: ctx.deps.events,
    jobs: ctx.deps.jobs,
    config,
  };
}

function actorFromRun(ctx: RunContext) {
  return { spaceId: ctx.run.spaceId, userId: ctx.run.userId };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Workspace operation failed.";
}

async function loadAuthorizedTaskForTool(ctx: RunContext) {
  const taskId = ctx.source.devTask?.taskId;
  if (!taskId) return null;
  return assertAuthorizedDevTask(ctx.deps.prisma, actorFromRun(ctx), taskId, {
    authorizedRoots: workspaceDepsFromRun(ctx).config.authorizedRoots,
  });
}

export const devWorkspaceTools: ToolHandlers = {
  [WORKSPACE_LIST_FILES_TOOL]: async (ctx, call: ToolCall) => {
    const parsed = ListFilesArgsSchema.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    try {
      const task = await loadAuthorizedTaskForTool(ctx);
      if (!task) return call.finish({ error: "No development task is bound to this run." });
      const files = await listWorkspaceFiles({
        repoPath: task.project.repositoryPath,
        worktreePath: task.workspacePath,
        baseCommit: task.baseCommit,
        prefix: parsed.data.prefix,
      });
      return call.finish({ files, count: files.length });
    } catch (error) {
      return call.finish({ error: errorMessage(error) });
    }
  },
  [WORKSPACE_READ_FILE_TOOL]: async (ctx, call: ToolCall) => {
    const parsed = ReadFileArgsSchema.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    try {
      const task = await loadAuthorizedTaskForTool(ctx);
      if (!task) return call.finish({ error: "No development task is bound to this run." });
      const result = await readWorkspaceFile({
        repoPath: task.project.repositoryPath,
        worktreePath: task.workspacePath,
        baseCommit: task.baseCommit,
        relativePath: parsed.data.path,
        startLine: parsed.data.start_line,
        endLine: parsed.data.end_line,
        extraSecrets: ctx.secrets,
      });
      return call.finish(result);
    } catch (error) {
      return call.finish({ error: errorMessage(error) });
    }
  },
  [WORKSPACE_SEARCH_FILES_TOOL]: async (ctx, call: ToolCall) => {
    const parsed = SearchFilesArgsSchema.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    try {
      const task = await loadAuthorizedTaskForTool(ctx);
      if (!task) return call.finish({ error: "No development task is bound to this run." });
      const matches = await searchWorkspaceFiles({
        repoPath: task.project.repositoryPath,
        worktreePath: task.workspacePath,
        baseCommit: task.baseCommit,
        query: parsed.data.query,
        prefix: parsed.data.prefix,
        extraSecrets: ctx.secrets,
      });
      return call.finish({ matches, count: matches.length });
    } catch (error) {
      return call.finish({ error: errorMessage(error) });
    }
  },
  [WORKSPACE_STATUS_TOOL]: async (ctx, call: ToolCall) => {
    try {
      const taskId = ctx.source.devTask?.taskId;
      if (!taskId) return call.finish({ error: "No development task is bound to this run." });
      const detail = await getDevTaskDetail(workspaceDepsFromRun(ctx), actorFromRun(ctx), taskId);
      return call.finish({
        taskId: detail.id,
        title: detail.title,
        status: detail.status,
        baseRef: detail.baseRef,
        baseCommit: detail.baseCommit,
        workspaceGeneration: detail.workspaceGeneration,
        activePlanVersion: detail.activePlanVersion,
        approvedPlanVersion: detail.approvedPlanVersion,
        approvedWorkspaceGeneration: detail.approvedWorkspaceGeneration,
        reconciliation: detail.reconciliation,
        activeCandidate: detail.activeCandidate
          ? {
              id: detail.activeCandidate.id,
              sequence: detail.activeCandidate.sequence,
              treeDigest: detail.activeCandidate.treeDigest,
              changedFiles: detail.activeCandidate.changedFiles.map((file) => ({
                path: file.path,
                status: file.status,
                additions: file.additions,
                deletions: file.deletions,
              })),
            }
          : null,
        checks: detail.checks.slice(0, 10).map((check) => ({
          id: check.id,
          candidateId: check.candidateId,
          checkName: check.checkName,
          status: check.status,
          exitCode: check.exitCode,
        })),
      });
    } catch (error) {
      return call.finish({ error: errorMessage(error) });
    }
  },
  [WORKSPACE_READ_DIFF_TOOL]: async (ctx, call: ToolCall) => {
    const parsed = ReadDiffArgsSchema.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    try {
      const taskId = ctx.source.devTask?.taskId;
      if (!taskId) return call.finish({ error: "No development task is bound to this run." });
      const detail = await getDevTaskDetail(workspaceDepsFromRun(ctx), actorFromRun(ctx), taskId);
      if (!detail.activeCandidate) {
        return call.finish({ candidateId: null, patchText: "", changedFiles: [] });
      }
      if (parsed.data.path) {
        const file = detail.activeCandidate.changedFiles.find(
          (entry) => entry.path === parsed.data.path,
        );
        if (!file) {
          return call.finish({
            error: `File "${parsed.data.path}" is not in the current candidate diff.`,
          });
        }
        return call.finish({
          candidateId: detail.activeCandidate.id,
          path: file.path,
          status: file.status,
          patch: file.patch,
        });
      }
      return call.finish({
        candidateId: detail.activeCandidate.id,
        sequence: detail.activeCandidate.sequence,
        treeDigest: detail.activeCandidate.treeDigest,
        patchText: detail.activeCandidate.patchText.slice(0, 24_000),
        truncated: detail.activeCandidate.patchText.length > 24_000,
      });
    } catch (error) {
      return call.finish({ error: errorMessage(error) });
    }
  },
  [WORKSPACE_SAVE_PLAN_TOOL]: async (ctx, call: ToolCall) => {
    if (ctx.run.trigger === BACKGROUND_HELPER_TRIGGER) {
      return call.finish({ error: DEV_TASK_HELPER_WRITE_DISABLED_REASON });
    }
    const parsed = SavePlanArgsSchema.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    try {
      const taskId = ctx.source.devTask?.taskId;
      if (!taskId) return call.finish({ error: "No development task is bound to this run." });
      const plan = await saveDevPlanRevision(workspaceDepsFromRun(ctx), actorFromRun(ctx), {
        taskId,
        summary: parsed.data.summary,
        planSteps: parsed.data.steps,
        writeScope: parsed.data.write_scope,
        namedChecks: parsed.data.named_checks ?? [],
        createdByActor: "bot",
      });
      return call.finish({
        ok: true,
        planVersion: plan.version,
        status: plan.status,
        note: "Plan saved as draft. Wait for the user to approve this plan revision before editing files.",
      });
    } catch (error) {
      return call.finish({ error: errorMessage(error) });
    }
  },
  [WORKSPACE_WRITE_FILE_TOOL]: async (ctx, call: ToolCall) => {
    if (ctx.run.trigger === BACKGROUND_HELPER_TRIGGER) {
      return call.finish({ error: DEV_TASK_HELPER_WRITE_DISABLED_REASON });
    }
    const parsed = WriteFileArgsSchema.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    try {
      const task = await loadAuthorizedTaskForTool(ctx);
      if (!task) return call.finish({ error: "No development task is bound to this run." });
      const candidate = await applyApprovedTaskEdit(workspaceDepsFromRun(ctx), actorFromRun(ctx), {
        taskId: task.id,
        planVersion: task.activePlanVersion,
        workspaceGeneration: task.workspaceGeneration,
        operationKey: `tool:${call.effectKey}`,
        path: parsed.data.path,
        content: parsed.data.content,
        summary: parsed.data.summary,
        extraSecrets: ctx.secrets,
      });
      return call.finish({
        ok: true,
        candidateId: candidate.id,
        sequence: candidate.sequence,
        treeDigest: candidate.treeDigest,
        changedFiles: candidate.changedFiles.map((file) => ({
          path: file.path,
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
        })),
      });
    } catch (error) {
      return call.finish({ error: errorMessage(error) });
    }
  },
  [WORKSPACE_DELETE_FILE_TOOL]: async (ctx, call: ToolCall) => {
    if (ctx.run.trigger === BACKGROUND_HELPER_TRIGGER) {
      return call.finish({ error: DEV_TASK_HELPER_WRITE_DISABLED_REASON });
    }
    const parsed = DeleteFileArgsSchema.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    try {
      const task = await loadAuthorizedTaskForTool(ctx);
      if (!task) return call.finish({ error: "No development task is bound to this run." });
      const candidate = await applyApprovedTaskEdit(workspaceDepsFromRun(ctx), actorFromRun(ctx), {
        taskId: task.id,
        planVersion: task.activePlanVersion,
        workspaceGeneration: task.workspaceGeneration,
        operationKey: `tool:${call.effectKey}`,
        path: parsed.data.path,
        deleteFile: true,
        summary: parsed.data.summary,
        extraSecrets: ctx.secrets,
      });
      return call.finish({
        ok: true,
        candidateId: candidate.id,
        sequence: candidate.sequence,
        treeDigest: candidate.treeDigest,
      });
    } catch (error) {
      return call.finish({ error: errorMessage(error) });
    }
  },
  [WORKSPACE_RUN_CHECK_TOOL]: async (ctx, call: ToolCall) => {
    if (ctx.run.trigger === BACKGROUND_HELPER_TRIGGER) {
      return call.finish({ error: DEV_TASK_HELPER_WRITE_DISABLED_REASON });
    }
    const parsed = RunCheckArgsSchema.safeParse(call.args);
    if (!parsed.success) return call.finish({ error: argsError(parsed.error) });
    try {
      const task = await loadAuthorizedTaskForTool(ctx);
      if (!task) return call.finish({ error: "No development task is bound to this run." });
      if (!task.activeCandidateId) {
        return call.finish({
          error: "No candidate diff exists yet. Make an approved edit before running checks.",
        });
      }
      const check = await runDevTaskCheck(workspaceDepsFromRun(ctx), actorFromRun(ctx), {
        taskId: task.id,
        candidateId: task.activeCandidateId,
        checkName: parsed.data.check_name,
        operationKey: `tool:${call.effectKey}`,
        extraSecrets: ctx.secrets,
      });
      return call.finish({
        ok: check.status === "passed",
        checkId: check.id,
        candidateId: check.candidateId,
        checkName: check.checkName,
        status: check.status,
        exitCode: check.exitCode,
        output: check.output.slice(0, 8_000),
      });
    } catch (error) {
      return call.finish({ error: errorMessage(error) });
    }
  },
};
