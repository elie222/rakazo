import {
  SandboxDiskTooLargeError,
  SandboxRateLimitError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
} from "@rakazo/adapter-kit";
import type { RunStatus } from "@rakazo/contracts";
import {
  assertTransition,
  BACKGROUND_HELPER_TRIGGER,
  displayName,
  isConversationalRun,
  isTerminal,
  MODEL_SIGN_IN_EXPIRED_ERROR,
  nextFence,
  PERSON_RUN_TRIGGERS,
  redactSecrets,
  truncatePlainText,
  userRunError,
} from "@rakazo/core";
import type { Bot, Prisma, PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  databaseOutage,
  retryWhileDatabaseUnavailable,
  spaceTakesWork,
  THREAD_LOCK_TRANSACTION_OPTIONS,
  withTransactionRetry,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { sanitizedError } from "@rakazo/logging/monitoring";
import {
  routineSleepNotAfter,
  scheduleComputerSleep,
  sleepDeferReason,
} from "../../computers/computer-idle.js";
import type { ComputerExecutionLease } from "../../computers/computer-lifecycle.js";
import {
  ComputerBusyError,
  releaseComputerExecutionLease,
} from "../../computers/computer-lifecycle.js";
import { withComputerScreenAvailability } from "../../computers/screens/computer-screens.js";
import { returnBotMessageOutcome } from "../../messaging/bot-messages.js";
import { pauseRoutineAfterRepeatedFailures } from "../../routines/routine-failure-pause.js";
import { VaultKeyUnavailableError } from "../../secrets/bot-secrets.js";
import { returnHelperOutcome } from "../../tasks/background-helpers.js";
import {
  computerNeedsRecovery,
  computerRunError,
  RunComputerFailedError,
} from "../assembly/run-computer.js";
import type { RunComputerUseState, RunLeaseState } from "../assembly/run-context.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import type { TakeoverResumeCheckpoint } from "../turn/takeover-resume.js";
import { continueRunClaimFence, TAKEOVER_RESUME_CHECKPOINTS } from "../turn/takeover-resume.js";
import { wakeRun } from "../wakeups/wake-run.js";
import {
  claimWaitsForChat,
  isWaitingForFirstChatTurn,
  startNextRunWaitingOnChat,
} from "./chat-wait.js";
import { notifyRun } from "./run-notifications.js";
import { RunOriginUnauthorizedError } from "./run-origin.js";

/**
 * Avoid an expensive remote workspace export when a turn never touched the computer. A failed
 * export does not fail the run: its work is done, the computer keeps the files, and the idle
 * sleep checkpoints them again before stopping it. Only cancelling the run stops it.
 */
export function createRunWorkspaceCheckpoint(
  checkpoint: (target?: string) => Promise<unknown>,
  computer: { id: string; kind: string },
  signal?: AbortSignal,
  cancellationState?: () => { shuttingDown: boolean; leaseValid: boolean },
) {
  type Save = "clean" | "local" | { target: string };
  let save: Save = "clean";
  function logCancellation(phase: "before_start" | "in_progress") {
    getLogger().info("computer.checkpoint_cancelled", {
      "computer.id": computer.id,
      provider: computer.kind,
      phase,
      ...cancellationState?.(),
    });
  }
  return {
    pendingTarget() {
      return typeof save === "object" ? save.target : undefined;
    },
    hasLocalChanges() {
      return save === "local";
    },
    resume(target: string) {
      if (save === "clean") save = { target };
    },
    markDirty() {
      save = "local";
    },
    markFiles(files: readonly unknown[]) {
      if (files.length > 0) save = "local";
    },
    async flush() {
      if (save === "clean") return false;
      if (signal?.aborted) {
        logCancellation("before_start");
        signal.throwIfAborted();
      }
      const pending = save;
      save = "clean";
      try {
        await checkpoint(pending === "local" ? undefined : pending.target);
        return true;
      } catch (error) {
        if (save === "clean") save = pending;
        if (signal?.aborted) {
          logCancellation("in_progress");
          throw error;
        }
        getLogger().warn("computer.checkpoint_deferred", {
          "computer.id": computer.id,
          provider: computer.kind,
          reason: sleepDeferReason(error),
          error,
        });
        return false;
      }
    },
  };
}

export async function computerScreenToolResult(
  work: () => Promise<unknown>,
  finish?: (result: unknown) => Promise<unknown>,
) {
  const result = await withComputerScreenAvailability(work);
  return finish ? finish(result) : result;
}

/** Fails a run that never reached the model and tells the people waiting on it. */
export async function failRunBeforeTurn(
  deps: ExecutorDeps,
  run: {
    id: string;
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
    taskId: string;
    trigger: string;
    routineId?: string | null;
    sourceMessageId?: string | null;
  },
  botName: string,
  lease: { attemptId: string; workerId: string; fence: number },
  message: string,
  options?: { pauseRoutineOnRepeat?: boolean },
): Promise<boolean> {
  const failed = await deps.events.finalizeRun({
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    runId: run.id,
    taskId: run.taskId,
    attemptId: lease.attemptId,
    leaseOwner: lease.workerId,
    leaseFence: lease.fence,
    outcome: "failed",
    error: message,
    // Nothing has run yet, so the reply can start afresh once the sign-in is renewed.
    retryable:
      run.trigger === "user" && lease.fence === 1 && message === MODEL_SIGN_IN_EXPIRED_ERROR,
  });
  if (!failed) return false;
  await enqueueSteeringContinuation(deps, failed.continuationRunId);
  if (options?.pauseRoutineOnRepeat && run.trigger === "routine" && run.routineId) {
    await pauseRoutineAfterRepeatedFailures(deps, {
      routineId: run.routineId,
      userId: run.userId,
      spaceId: run.spaceId,
      botId: run.botId,
    });
  }
  if (run.trigger === "bot_message") {
    await returnBotMessageOutcome(
      deps,
      run,
      { id: run.botId, name: botName },
      `Could not complete the delegated request: ${message}`,
      "status",
      { forceUnread: true },
    ).catch((error) => getLogger().error("bot message failure return", error));
  }
  if (run.trigger === BACKGROUND_HELPER_TRIGGER) {
    // The chat that started the helper hears about its failure there, so it sends no push.
    await returnHelperOutcome(deps, run, { status: "failed", text: message }).catch((error) =>
      getLogger().error("background helper failure return", error),
    );
  } else if (!failed.continuationRunId) {
    await notifyRun(deps, run, {
      kind: "failure",
      title: `${displayName(botName, "Bot")} failed`,
      body: message,
      botId: run.botId,
      threadId: run.threadId,
    });
  }
  return true;
}

/** Starts the steered run that was waiting on this one, if any. */
export async function enqueueSteeringContinuation(
  deps: Pick<ExecutorDeps, "jobs">,
  continuationRunId: string | null,
): Promise<void> {
  if (continuationRunId) await wakeRun(deps.jobs, continuationRunId);
}

export async function renewRunLease(
  deps: ExecutorDeps,
  runId: string,
  workerId: string,
  fence: number,
): Promise<boolean> {
  const renewed = await deps.prisma.run.updateMany({
    where: {
      id: runId,
      status: "running",
      leaseOwner: workerId,
      leaseFence: fence,
    },
    data: { leaseExpiresAt: new Date(Date.now() + 5 * 60_000) },
  });
  return renewed.count === 1;
}

/** Consecutive setup failures, including this one, after which a run fails instead of retrying. */
export const RUN_SETUP_FAILURE_LIMIT = 8;

/** The most of a setup failure's reason an attempt keeps; the log line has the whole error. */
export const RUN_SETUP_FAILURE_REASON_MAX = 2_000;

/** A paused turn's pending tool is not offered right now, such as after the user unpaired their computer. */
export class PausedTurnToolsUnavailableError extends Error {
  constructor() {
    super(
      "A tool this paused task was using is not available, so it cannot continue. Start the task again.",
    );
    this.name = "PausedTurnToolsUnavailableError";
  }
}

/**
 * A paused turn's saved model is not in its provider's catalog right now. A catalog that could
 * not be read looks the same, so setup retries it quietly; past the retry limit the run fails.
 */
export class PausedTurnModelUnlistedError extends Error {
  constructor() {
    super(
      "A model this paused task was using is no longer offered by its provider, so it cannot continue. Choose another model and start the task again.",
    );
    this.name = "PausedTurnModelUnlistedError";
  }
}

/**
 * Setup failures in a row before the current attempt. Busy-computer and database waits are
 * setup_failed attempts without an error; they neither count nor break the streak. Any error
 * text counts: an earlier release wrote one fixed text where this one writes the reason.
 */
export async function setupFailureStreak(prisma: PrismaClient, runId: string): Promise<number> {
  const recent = await prisma.attempt.findMany({
    where: {
      runId,
      status: { not: "running" },
      NOT: { status: "setup_failed", error: null },
    },
    orderBy: { fence: "desc" },
    take: RUN_SETUP_FAILURE_LIMIT,
    select: { status: true },
  });
  const streak = recent.findIndex((attempt) => attempt.status !== "setup_failed");
  return streak === -1 ? recent.length : streak;
}

export function computerRetryDelay(fence: number): number {
  return Math.min(10_000, 250 * 2 ** Math.min(Math.max(fence - 1, 0), 5));
}

/**
 * An outage at the computer provider usually lasts minutes, so the retries a run gets before
 * failing are spread over about a quarter of an hour instead of spent within seconds.
 */
export function providerOutageRetryDelay(priorFailures: number): number {
  return Math.min(5 * 60_000, 15_000 * 2 ** Math.min(priorFailures, 5));
}

/**
 * A bot uses its computer for one run at a time, and runs that found it held wait without
 * a retry timer. The run releasing it starts the next one due. Runs backing off after a
 * failure keep their delay. A person waiting for an answer goes before background work.
 */
export async function startNextWaitingRun(
  deps: ExecutorDeps,
  botId: string,
  releasedBy: string,
): Promise<void> {
  const now = new Date();
  const due: Prisma.RunWhereInput = {
    botId,
    id: { not: releasedBy },
    OR: [
      { status: "queued", OR: [{ wakeAt: null }, { wakeAt: { lte: now } }] },
      { status: "waiting_takeover", wakeAt: { lte: now } },
    ],
  };
  const oldest = (where: Prisma.RunWhereInput) =>
    deps.prisma.run.findFirst({
      where,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true },
    });
  const next =
    (await oldest({ ...due, trigger: { in: [...PERSON_RUN_TRIGGERS] } })) ?? (await oldest(due));
  if (next) await wakeRun(deps.jobs, next.id);
}

/** Open the model only while this worker still owns the running lease. */
export function mayOpenModelStream(
  run: { status: string; leaseOwner: string | null; leaseFence: number | null } | null,
  workerId: string,
  fence: number,
  aborted: boolean,
): boolean {
  return (
    run?.status === "running" && run.leaseOwner === workerId && run.leaseFence === fence && !aborted
  );
}

function computerRunRequeueData(
  resumeCheckpoint: TakeoverResumeCheckpoint | null,
  error: string | null = null,
  heldForTakeover = false,
) {
  return {
    status:
      heldForTakeover && !resumeCheckpoint ? ("waiting_takeover" as const) : ("queued" as const),
    error,
    leaseOwner: null,
    leaseExpiresAt: null,
    checkpoint: resumeCheckpoint,
  };
}

async function writeComputerRunRequeue(
  db: Prisma.TransactionClient,
  runId: string,
  workerId: string,
  fence: number,
  resumeCheckpoint: TakeoverResumeCheckpoint | null,
  heldForTakeover = false,
  error: string | null = null,
  retryAt: Date | null = new Date(Date.now() + computerRetryDelay(fence)),
): Promise<boolean> {
  const whereLease = {
    id: runId,
    status: "running" as const,
    leaseOwner: workerId,
    leaseFence: fence,
  };
  // With no retry timer a parked run (including a due waiting_takeover steering turn)
  // stays due for the release instead of dropping its wake.
  const wakeAt = retryAt ?? new Date();
  const releasedHold = {
    status: "queued" as const,
    wakeAt,
    error,
    leaseOwner: null,
    leaseExpiresAt: null,
  };
  const preserve = await db.run.updateMany({
    where: {
      ...whereLease,
      checkpoint: { in: [...TAKEOVER_RESUME_CHECKPOINTS] },
    },
    data: releasedHold,
  });
  if (preserve.count === 1) return true;
  const requeue = computerRunRequeueData(resumeCheckpoint, error, heldForTakeover);
  const planned = await db.run.updateMany({
    where: { ...whereLease, checkpoint: null },
    data: { ...requeue, wakeAt },
  });
  if (planned.count === 1) return true;
  const retried = await db.run.updateMany({
    where: {
      ...whereLease,
      checkpoint: { in: [...TAKEOVER_RESUME_CHECKPOINTS] },
    },
    data: releasedHold,
  });
  return retried.count === 1;
}

async function interruptAttempt(tx: Prisma.TransactionClient, runId: string, fence: number) {
  await tx.attempt.updateMany({
    where: { runId, fence, status: "running" },
    data: { status: "interrupted", finishedAt: new Date() },
  });
}

/**
 * This worker stopped working on a run it still owns, because it is stopping or the database
 * went away mid-turn. Queue it to start again. No failure is recorded, and the lease does not
 * keep the next attempt from claiming it.
 */
export async function requeueInterruptedRun(
  deps: ExecutorDeps,
  runId: string,
  workerId: string,
  fence: number,
  wakeAt = new Date(),
  quotaWait?: {
    threadId: string;
    bot: Pick<Bot, "id" | "spaceId" | "modelProvider" | "modelId" | "modelCredentialId">;
  },
  heldForTakeover = false,
): Promise<boolean> {
  const leaseMatch = { id: runId, leaseOwner: workerId, leaseFence: fence };
  const release = async (db: Prisma.TransactionClient, at: Date, waiting = false) => {
    const baseData = { error: null, leaseOwner: null, leaseExpiresAt: null, wakeAt: at };
    const releaseAnswered = () =>
      db.run.updateMany({
        where: {
          ...leaseMatch,
          status: "running",
          checkpoint: { in: [...TAKEOVER_RESUME_CHECKPOINTS] },
        },
        data: { status: "queued", ...baseData },
      });
    // Preserve a takeover answer stamped while this turn ran instead of returning to
    // waiting_takeover or overwriting the resume checkpoint with a quota marker.
    if (heldForTakeover || waiting) {
      const answered = await releaseAnswered();
      if (answered.count === 1) return answered;
    }
    const released = await db.run.updateMany({
      where: {
        ...leaseMatch,
        status: "running",
        ...(heldForTakeover || waiting
          ? {
              OR: [
                { checkpoint: null },
                { checkpoint: { notIn: [...TAKEOVER_RESUME_CHECKPOINTS] } },
              ],
            }
          : {}),
      },
      data: {
        status: heldForTakeover ? "waiting_takeover" : "queued",
        ...baseData,
        ...(waiting && { checkpoint: "quota" }),
      },
    });
    if (released.count === 1 || (!heldForTakeover && !waiting)) return released;
    return releaseAnswered();
  };

  if (quotaWait) {
    const result = await deps.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${quotaWait.threadId} FOR UPDATE`;
      // A switch before this lock has already tried to wake the still-running turn.
      // A later switch waits for commit and can see the queued quota wait.
      const { bot } = quotaWait;
      const [current] = await tx.$queryRaw<
        Array<Pick<Bot, "modelProvider" | "modelId" | "modelCredentialId">>
      >`
        SELECT "modelProvider", "modelId", "modelCredentialId" FROM bots
        WHERE id = ${bot.id} FOR SHARE`;
      if (!current) return null;
      const waiting =
        current.modelProvider === bot.modelProvider &&
        current.modelId === bot.modelId &&
        current.modelCredentialId === bot.modelCredentialId;
      const at = waiting ? wakeAt : new Date();
      const released = await release(tx, at, waiting);
      if (released.count !== 1) return null;

      await interruptAttempt(tx, runId, fence);
      if (!waiting) return { at };
      const event = await appendEventInTransaction(tx, {
        spaceId: bot.spaceId,
        threadId: quotaWait.threadId,
        botId: bot.id,
        runId,
        type: "thread.progress",
        payload: {
          text: "Waiting for model usage limit",
          activity: true,
          quotaRetryAt: wakeAt.getTime(),
        },
      });
      return { at, event };
    }, THREAD_LOCK_TRANSACTION_OPTIONS);

    if (!result) return false;
    wakeAt = result.at;
    if (result.event)
      await bestEffort(
        "run.quota_wait.notify",
        deps.events.notify(quotaWait.threadId, result.event.seq),
      );
  } else {
    const released = await deps.prisma.$transaction(async (tx) => {
      const result = await release(tx, wakeAt);
      if (result.count === 1) await interruptAttempt(tx, runId, fence);
      return result;
    });
    if (released.count !== 1) return false;
  }

  await wakeRun(deps.jobs, runId, { at: wakeAt, keepExisting: true });
  return true;
}

/**
 * `untilReleased` is for a computer another run of the same bot holds: the run waits
 * without a retry timer, and the run releasing the computer starts it.
 */
export async function requeueComputerRun(
  deps: ExecutorDeps,
  runId: string,
  workerId: string,
  fence: number,
  resumeCheckpoint: TakeoverResumeCheckpoint | null,
  heldForTakeover = false,
  untilReleased = false,
): Promise<void> {
  const retryAt = new Date(Date.now() + computerRetryDelay(fence));
  const released = await deps.prisma.$transaction(async (tx) => {
    const changed = await writeComputerRunRequeue(
      tx,
      runId,
      workerId,
      fence,
      resumeCheckpoint,
      heldForTakeover,
      null,
      untilReleased ? null : retryAt,
    );
    if (changed) await interruptAttempt(tx, runId, fence);
    return changed;
  });
  if (!released || untilReleased) return;
  await wakeRun(deps.jobs, runId, { at: retryAt });
}

/**
 * Claims a due run for this worker under a new fence and marks it running. Undefined when the
 * run is not due, another worker holds it, or its Space takes no new work.
 */
export async function claimRun(
  deps: ExecutorDeps,
  run: {
    id: string;
    spaceId: string;
    botId: string;
    threadId: string;
    trigger: string;
    clientNonce: string | null;
    status: string;
    checkpoint: string | null;
    leaseFence: number;
    startedAt: Date | null;
    lateSince: Date | null;
    createdAt: Date;
  },
  workerId: string,
) {
  const fence = nextFence(run.leaseFence);
  // A Space being deleted starts nothing; its runs wait for the deletion to end or be called
  // off. Lock in Space, thread, run order.
  const firstChat =
    run.status === "queued" &&
    run.trigger === "user" &&
    run.leaseFence === 0 &&
    run.checkpoint === null &&
    run.startedAt === null;
  const waitsForChat = isWaitingForFirstChatTurn(run);
  const leaseRun = () =>
    deps.prisma.$transaction(
      async (tx) => {
        if (!(await spaceTakesWork(tx, run.spaceId)))
          return { count: 0, startedAt: null as Date | null };
        // A human follow-up is created under the thread lock. Take it before checking the queue
        // so the run sees the committed follow-up, or its own claim is seen by follow-up creation.
        if (waitsForChat) {
          await tx.$queryRaw`SELECT id FROM threads WHERE id = ${run.threadId} FOR NO KEY UPDATE`;
        }
        const now = new Date();
        const claimed = await tx.run.updateMany({
          where: {
            id: run.id,
            ...continueRunClaimFence(run),
            ...(waitsForChat ? { AND: [claimWaitsForChat(run, now)] } : {}),
            OR: [
              { status: "queued", OR: [{ wakeAt: null }, { wakeAt: { lte: now } }] },
              // Human waits only resume on an explicit wake (answer or due retry), never a stale continue.
              { status: { in: ["waiting_input", "waiting_takeover"] }, wakeAt: { lte: now } },
              {
                status: { in: ["leased", "running"] },
                leaseExpiresAt: { lte: now },
              },
            ],
          },
          data: {
            // A fresh chat has no interrupted attempt to retire. Publish its lease,
            // running state and start time atomically under the original claim predicate.
            status: firstChat ? "running" : "leased",
            ...(firstChat ? { computerUseStartedAt: null, startedAt: now } : {}),
            leaseOwner: workerId,
            leaseFence: fence,
            leaseExpiresAt: new Date(Date.now() + 5 * 60_000),
            error: null,
            checkpoint: null,
            wakeAt: null,
          },
        });
        // A crashed worker never reaches finishRunAttempt. Retire only attempts
        // fenced out by this successful takeover, in the same transaction.
        if (claimed.count === 1 && (run.status === "running" || run.status === "leased")) {
          await tx.attempt.updateMany({
            where: { runId: run.id, fence: { lt: fence }, status: "running" },
            data: { status: "interrupted", finishedAt: now },
          });
        }
        // For an ordinary first-turn user chat, read computerSwitching while we already hold
        // the transaction connection so startClaimedAttempt skips a separate bot lookup, while
        // keeping attempt creation after claim commit so post-claim DB failovers still recover.
        let computerSwitching: boolean | undefined;
        if (
          claimed.count === 1 &&
          firstChat &&
          typeof tx.$queryRaw === "function" &&
          typeof deps.prisma.$connect === "function"
        ) {
          const [row] = await tx.$queryRaw<Array<{ computerSwitching: boolean }>>`
            SELECT "computerSwitching" FROM bots WHERE id = ${run.botId}
          `;
          if (row) computerSwitching = row.computerSwitching;
        }
        return {
          count: claimed.count,
          startedAt: firstChat ? now : null,
          computerSwitching,
        };
      },
      waitsForChat ? THREAD_LOCK_TRANSACTION_OPTIONS : undefined,
    );
  const leased = await withTransactionRetry(leaseRun);
  if (leased.count !== 1) return undefined;

  // A first user turn cannot start without advancing the lease fence checked above.
  // Re-read on retries and takeovers to preserve the original start and lateness.
  // Keep `current.startedAt` as the prior value (`null` for fresh chats) so assembly's
  // recovery checks still distinguish a fresh chat from a resumed attempt.
  const current =
    run.status === "queued" && run.trigger === "user" && run.leaseFence === 0
      ? { startedAt: run.startedAt, lateSince: run.lateSince }
      : await deps.prisma.run.findUniqueOrThrow({
          where: { id: run.id },
          select: { startedAt: true, lateSince: true },
        });
  assertTransition("leased", "running");
  if (firstChat) {
    return {
      fence,
      current,
      stampedStartedAt: leased.startedAt,
      computerSwitching: leased.computerSwitching,
    };
  }
  const started = await deps.prisma.run.updateMany({
    where: {
      id: run.id,
      status: "leased",
      leaseOwner: workerId,
      leaseFence: fence,
    },
    data: { status: "running", computerUseStartedAt: null },
  });
  if (started.count !== 1) return undefined;
  return {
    fence,
    current,
    stampedStartedAt: null as Date | null,
    computerSwitching: undefined as boolean | undefined,
  };
}

/**
 * Setup failed before the run's turn: requeue it for another try, or fail it once setup has
 * failed too many times in a row.
 */
export async function retryRunSetup(
  deps: ExecutorDeps,
  run: Parameters<typeof failRunBeforeTurn>[1],
  attempt: { id: string; workerId: string; fence: number },
  plan: {
    resumeCheckpoint: TakeoverResumeCheckpoint | null;
    heldForTakeover: boolean;
    dispatchHandedOff: boolean;
    leaseValid: boolean;
    secrets: string[];
  },
  failure: unknown,
): Promise<void> {
  const runId = run.id;
  const { workerId, fence } = attempt;
  const { resumeCheckpoint, heldForTakeover, dispatchHandedOff, secrets: runSecrets } = plan;
  // An abort while stopping is not a setup failure, and must not spend the
  // retry budget that eventually fails the run.
  if (deps.shutdownSignal?.aborted) return;
  // A failed computer start is told to the user as the computer's, and classified by its cause.
  const setupError = failure instanceof RunComputerFailedError ? failure.computerError : failure;
  const computerBusy = setupError instanceof ComputerBusyError;
  // The outage logs itself once, and waiting it out is not a failed setup.
  const databaseDown = databaseOutage.failed(setupError, "run setup");
  const retryForever = computerBusy || databaseDown;
  // Only Recover brings this computer back, so the run ends now rather than starting it again.
  const recoveryRequired = computerNeedsRecovery(setupError);
  const diskTooLarge = setupError instanceof SandboxDiskTooLargeError;
  const setupMessage = redactSecrets(
    recoveryRequired
      ? computerRunError(setupError)
      : userRunError(diskTooLarge ? setupError : failure),
    runSecrets,
  );
  const reportedSetupError = sanitizedError(setupError, (text) => redactSecrets(text, runSecrets));
  // An outage at the computer provider or the key manager, or a paused turn's tool going
  // offline, is retried like any setup failure, but is not a Rakazo bug to report.
  const providerOutage =
    setupError instanceof SandboxUnavailableError ||
    setupError instanceof SandboxRateLimitError ||
    setupError instanceof SandboxUnresponsiveError ||
    setupError instanceof PausedTurnToolsUnavailableError ||
    setupError instanceof PausedTurnModelUnlistedError ||
    setupError instanceof VaultKeyUnavailableError;
  // Computer recovery needs user action, and a task without authorization must end.
  const cannotContinue =
    recoveryRequired || diskTooLarge || setupError instanceof RunOriginUnauthorizedError;
  // Named here, not left to the log context, so the line is found by run wherever it is written.
  const runFields = {
    "run.id": runId,
    "space.id": run.spaceId,
    "thread.id": run.threadId,
    "bot.id": run.botId,
  };
  // A lost lease aborted setup on purpose; whatever that interrupted is not a failure.
  if (databaseDown) {
    // Logged by the outage.
  } else if (providerOutage || cannotContinue || !plan.leaseValid) {
    getLogger().warn("run.setup_failed", { ...runFields, error: reportedSetupError });
  } else if (!computerBusy) {
    getLogger().error("run.setup_failed", reportedSetupError, runFields);
  }
  // Every write below is fenced by this attempt's lease, so each may wait out a failover.
  const whileDatabaseDown = <T>(source: string, write: () => Promise<T>) =>
    retryWhileDatabaseUnavailable(write, { source, signal: deps.shutdownSignal });
  const priorFailures =
    retryForever || cannotContinue
      ? 0
      : await whileDatabaseDown("run setup", () => setupFailureStreak(deps.prisma, runId));
  // The job reconciler re-enqueues a queued run whose job ran out of attempts, so a
  // setup that fails every time would retry forever. End the run instead.
  if (!retryForever && (cannotContinue || priorFailures >= RUN_SETUP_FAILURE_LIMIT - 1)) {
    const bot = await whileDatabaseDown("run setup", () =>
      deps.prisma.bot.findUnique({ where: { id: run.botId }, select: { name: true } }),
    );
    await failRunBeforeTurn(
      deps,
      run,
      bot?.name ?? "",
      { attemptId: attempt.id, workerId, fence },
      setupMessage,
      { pauseRoutineOnRepeat: diskTooLarge || recoveryRequired },
    );
    return;
  }
  const retryDelay = providerOutage
    ? providerOutageRetryDelay(priorFailures)
    : computerRetryDelay(fence);
  // One instant for the run and its wake-up job, so neither runs before the other.
  const retryAt = new Date(Date.now() + retryDelay);
  // The next claim must see this attempt when it computes the failure streak.
  const released = await whileDatabaseDown("run requeue", () =>
    deps.prisma.$transaction(async (tx) => {
      const releasedLease = await writeComputerRunRequeue(
        tx,
        runId,
        workerId,
        fence,
        resumeCheckpoint,
        heldForTakeover,
        retryForever ? null : "Run setup failed; retrying",
        retryAt,
      );
      if (!releasedLease) return false;
      await tx.attempt.update({
        where: { id: attempt.id, runId, fence, status: "running" },
        data: {
          status: "setup_failed",
          error: retryForever
            ? null
            : truncatePlainText(setupMessage, RUN_SETUP_FAILURE_REASON_MAX),
          finishedAt: new Date(),
        },
      });
      return true;
    }),
  );
  if (released) {
    if (retryForever || dispatchHandedOff) {
      await wakeRun(deps.jobs, runId, { at: retryAt });
      return;
    }
    throw new Error("Run setup failed; retrying", { cause: reportedSetupError });
  }
}

/** Releases what an attempt held, however it ended, and lets the next waiting run start. */
export async function finishRunAttempt(
  deps: ExecutorDeps,
  run: { id: string; botId: string; threadId: string; trigger?: string | null },
  attempt: { id: string; workerId: string; fence: number },
  state: {
    lease: RunLeaseState;
    computerUse: RunComputerUseState;
    computerLease: ComputerExecutionLease | null;
    heldForTakeover?: boolean;
  },
  cleanup: { endRunConnectorState: (runId: string) => void; settleHelpers: () => Promise<void> },
): Promise<void> {
  const runId = run.id;
  const { workerId, fence } = attempt;
  const { lease, computerUse, computerLease } = state;
  const { endRunConnectorState, settleHelpers } = cleanup;
  // This attempt stopped working on the run. Whether it paused, lost the
  // lease, was invalidated by the heartbeat or never finalised, the run
  // row decides whether this worker's run-scoped state may end: a
  // terminal run, or one another worker owns, never resumes here, while a
  // paused or requeued run keeps its sessions for its next attempt. A
  // successful finalisation already ended the state, and the terminal row
  // this reads then only repeats that.
  if (await runEndedForThisWorker(deps.prisma, { runId, leaseOwner: workerId })) {
    endRunConnectorState(runId);
  }
  if (!lease.retainComputer) {
    if (computerUse.screenRelease) {
      const releaseContext = computerUse.screenRelease.keepWarm
        ? { ...computerUse.screenRelease.context, keepScreenWarm: true }
        : computerUse.screenRelease.context;
      await deps.sandbox
        .releaseScreen?.(computerUse.screenRelease.computer, releaseContext)
        .catch(() => undefined);
    }
    if (computerLease && computerUse.screenRelease && lease.valid) {
      // Work started near the end of a long run gets the full background window.
      await bestEffort(
        "record foreground completion",
        deps.prisma.computer.updateMany({
          where: {
            id: computerLease.computerId,
            state: "running",
            providerRef: computerUse.screenRelease.computer.providerRef,
            executionLeases: {
              some: { runId, botId: computerLease.botId, fence: computerLease.fence },
            },
          },
          data: { lastForegroundAt: new Date() },
        }),
      );
    }
    await bestEffort(
      "release computer execution lease",
      releaseComputerExecutionLease(deps.prisma, computerLease),
    );
    if (computerLease && computerUse.screenRelease && lease.valid) {
      if (isConversationalRun(run.trigger)) {
        scheduleComputerSleep(deps.jobs, computerLease.computerId);
      } else if (computerUse.screenRelease.computer.started) {
        scheduleComputerSleep(deps.jobs, computerLease.computerId, routineSleepNotAfter());
      }
    }
    // A stopping process requeues this run instead, and a run handed back after a database
    // outage resumes here; either must keep its turn.
    if (!deps.shutdownSignal?.aborted && !lease.handedBack) {
      await startNextWaitingRun(deps, run.botId, runId).catch((error) =>
        getLogger().error("start next waiting run", error),
      );
    }
  }
  if (!deps.shutdownSignal?.aborted && !lease.handedBack) {
    await bestEffort("start next run waiting on the chat", startNextRunWaitingOnChat(deps, run));
  }
  if (deps.shutdownSignal?.aborted) {
    // A renewal still in flight must not treat this release as a lost lease.
    lease.completed = true;
    await requeueInterruptedRun(
      deps,
      runId,
      workerId,
      fence,
      undefined,
      undefined,
      state.heldForTakeover,
    ).catch((error) => getLogger().error("shutdown run requeue", error));
  }
  await deps.prisma.attempt
    .updateMany({
      where: { id: attempt.id, status: "running" },
      data: { status: "interrupted", finishedAt: new Date() },
    })
    .catch(() => undefined);
  await settleHelpers();
}

/** Whether a run this attempt could not finalize is over for this worker: it
 * reached a terminal state or another worker owns it, so its run-scoped state
 * may end. A run re-claimed by this worker under a newer fence — recovered, or
 * requeued after a pause — keeps its state for its next attempt. */
export async function runEndedForThisWorker(
  prisma: ExecutorDeps["prisma"],
  input: { runId: string; leaseOwner: string },
): Promise<boolean> {
  try {
    const run = await prisma.run.findUnique({
      where: { id: input.runId },
      select: { status: true, leaseOwner: true },
    });
    if (!run) return true;
    if (isTerminal(run.status as RunStatus)) return true;
    return run.leaseOwner !== null && run.leaseOwner !== input.leaseOwner;
  } catch {
    // Unknown keeps the state; the connector's idle bound still ends it.
    return false;
  }
}
