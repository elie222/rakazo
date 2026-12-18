import { existsSync } from "node:fs";
import path from "node:path";
import type { JobPublisher } from "@rakazo/adapter-kit";
import type { DevTaskCheck, ProjectCheckCommand } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { HeldLease } from "@rakazo/db";
import { assertLeaseHeld, IsolationError } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { CheckRunResult } from "./workspace-checks.js";
import {
  assertCheckRunnerReady,
  DEFAULT_CHECK_TIMEOUT_MS,
  runNamedProjectCheck,
} from "./workspace-checks.js";
import { captureWorkspaceSnapshot } from "./workspace-git.js";
import {
  detectAuthorizedChecksAtCommit,
  resolveAuthorizedProjectChecks,
  resolveAuthorizedRepository,
} from "./workspace-security.js";
import type { DevWorkspaceDeps, WorkspaceActor } from "./workspace-service-shared.js";
import {
  assertAuthorizedDevTask,
  mapCheck,
  parsePlanStringList,
  parseProjectCheckCommands,
  withTaskWriterLease,
} from "./workspace-service-shared.js";

function recoveryKey(checkId: string) {
  return `workspace.check-recover:${checkId}`;
}

type CheckDeps = DevWorkspaceDeps & { jobs: JobPublisher };

async function settleCheckOutcome(
  { prisma, jobs }: CheckDeps,
  lease: HeldLease,
  input: {
    taskId: string;
    checkId: string;
    candidateId: string;
    workspaceGeneration: number;
    planVersion: number;
    plannedChecks: string[];
    planCreatedAt: Date;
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
    } else {
      const results = await tx.devTaskCheck.findMany({
        where: {
          taskId: input.taskId,
          candidateId: input.candidateId,
          createdAt: { gte: input.planCreatedAt },
        },
        orderBy: { createdAt: "desc" },
        distinct: ["checkName"],
        select: { checkName: true, status: true },
      });
      const verified = input.plannedChecks.every((name) =>
        results.some((check) => check.checkName === name && check.status === "passed"),
      );
      await tx.devTask.update({
        where: { id: input.taskId },
        data: {
          status: verified ? "verified" : "review",
          lastReconciledAt: new Date(),
          version: { increment: 1 },
        },
      });
    }
    await jobs.cancelIn(tx, recoveryKey(input.checkId));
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
  deps: CheckDeps,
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
            operation: "workspace.check",
            status: { in: ["granted", "consumed"] },
          },
          select: { id: true, status: true },
        });
        if (!validGrant) {
          throw new ClientError("FORBIDDEN", "Approve checks for this plan before running them.");
        }
        if (validGrant.status === "granted") {
          await tx.devPlanGrant.update({
            where: { id: validGrant.id },
            data: { status: "consumed", consumedAt: new Date() },
          });
        }
      }
      await tx.devTask.updateMany({
        where: { id: task.id, status: "verified" },
        data: { status: "review", version: { increment: 1 } },
      });
      const check = await tx.devTaskCheck.create({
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
      const timeout = deps.config.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
      await deps.jobs.enqueueIn(tx, {
        name: "workspace.check-recover",
        payload: { checkId: check.id },
        replaceKey: recoveryKey(check.id),
        availableAt: new Date(Date.now() + timeout + 30_000),
      });
      return check;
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
            await deps.jobs.cancelIn(tx, recoveryKey(checkRow.id));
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

    const settled = await settleCheckOutcome(deps, lease, {
      taskId: task.id,
      checkId: checkRow.id,
      candidateId: candidate.id,
      workspaceGeneration: task.workspaceGeneration,
      planVersion: plan.version,
      plannedChecks,
      planCreatedAt: plan.createdAt,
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
