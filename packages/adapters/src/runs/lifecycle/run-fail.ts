import {
  ModelAccountError,
  ModelOutputError,
  SandboxAllowanceUsedError,
  SandboxDiskTooLargeError,
  SandboxProviderAccountError,
  SandboxRateLimitError,
  TransientModelError,
} from "@rakazo/adapter-kit";
import {
  BACKGROUND_HELPER_TRIGGER,
  containsSecret,
  displayName,
  MISSING_TOOL_FINAL_RESPONSE_ERROR,
  MODEL_CREDITS_EXHAUSTED_ERROR,
  MODEL_SIGN_IN_EXPIRED_ERROR,
  normalizeRunError,
  parseModelFallbackFailure,
  redactSecrets,
  userRunError,
} from "@rakazo/core";
import { isDatabaseUnavailable, retryWhileDatabaseUnavailable } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { sanitizedError } from "@rakazo/logging/monitoring";
import { returnBotMessageOutcome } from "../../messaging/bot-messages.js";
import {
  backOffRoutineAfterAccountError,
  modelAccountRefusal,
} from "../../routines/routine-backoff.js";
import { deleteEndedRoutine } from "../../routines/routine-end.js";
import { pauseRoutineAfterRepeatedFailures } from "../../routines/routine-failure-pause.js";
import { isStrategicInitiativeRun } from "../../routines/strategic-initiative.js";
import { rejectedRequestsOf } from "../../runtime/provider-request-shape.js";
import { returnHelperOutcome } from "../../tasks/background-helpers.js";
import { BrowserEgressUnavailableError } from "../assembly/run-browser-routing.js";
import {
  computerNeedsRecovery,
  computerRunError,
  RunComputerFailedError,
} from "../assembly/run-computer.js";
import type { RunContext, RunState } from "../assembly/run-context.js";
import { runPromotesMidTurnNarration } from "../assembly/run-replies.prompt.js";
import { scheduleRoutineRetry } from "../assembly/run-routines.js";
import {
  computerRetryDelay,
  enqueueSteeringContinuation,
  requeueInterruptedRun,
} from "./run-lifecycle.js";
import { notifyRun, runSendsFinishNotification } from "./run-notifications.js";
import { recordExplicitNoResponse } from "./run-progress.js";
import { extractNarrationText } from "./user-progress.js";

/** A group handoff already gave the work to another member, so the turn needs no reply. */
export function handoffEndedTurn(state: Pick<RunState, "handedOff">, error: unknown): boolean {
  return (
    state.handedOff &&
    error instanceof ModelOutputError &&
    error.message === MISSING_TOOL_FINAL_RESPONSE_ERROR
  );
}

/** The shape of a request the provider rejected for a reason nothing classified. */
function requestDetails(error: unknown): { "error.details"?: string } {
  const rejected = rejectedRequestsOf(error);
  return rejected ? { "error.details": JSON.stringify({ providerRequests: rejected }) } : {};
}

/**
 * The database went away mid-turn, which is no fault of the turn. Once the database answers
 * again, hand the run back as a stopping worker does, keeping its turn on the computer; it
 * starts again here and resumes. Its fence spaces out repeats, so a database that is only
 * saturated is not hammered. An outage longer than the wait leaves the run to lease expiry.
 */
export async function requeueRunAfterDatabaseOutage(ctx: RunContext): Promise<void> {
  const { deps, runId, workerId, fence } = ctx;
  const wakeAt = new Date(Date.now() + computerRetryDelay(fence));
  try {
    ctx.state.lease.handedBack = await retryWhileDatabaseUnavailable(
      () =>
        requeueInterruptedRun(
          deps,
          runId,
          workerId,
          fence,
          wakeAt,
          undefined,
          ctx.computer.heldForTakeover,
        ),
      { source: "run requeue", signal: deps.shutdownSignal },
    );
  } catch (error) {
    if (!isDatabaseUnavailable(error)) throw error;
  }
}

/** The turn failed: keep the reply streamed so far, record the error, and retry or notify. */
export async function failRun(
  ctx: RunContext,
  caughtError: unknown,
  model: {
    /** The run used the deployment's own model key. */
    ownCredential: boolean | undefined;
    active: Record<"model.provider" | "model.id", string>;
  },
) {
  const { deps, run, runId, bot, thread } = ctx;
  const { reply } = ctx.state;
  let error = caughtError;
  let computerFailed = false;
  // The whole failed start, kept for the log when the run reports one refusal from within it.
  let startFailure: unknown;
  // A refused account limit or a computer only Recover fixes needs user/operator action, not
  // setup-job retries. Keep the provisioning error even if aborting the model masked it.
  try {
    ctx.computer.lazy.throwIfFailed();
  } catch (computerError) {
    // Setup waits out a database outage, including one that kept a failed start unrecorded.
    if (isDatabaseUnavailable(computerError)) throw computerError;
    const refusal = [
      computerError,
      ...(computerError instanceof AggregateError ? computerError.errors : []),
    ].find(
      (cause) =>
        cause instanceof BrowserEgressUnavailableError ||
        cause instanceof SandboxRateLimitError ||
        cause instanceof SandboxAllowanceUsedError ||
        cause instanceof SandboxProviderAccountError,
    );
    if (!refusal && !computerNeedsRecovery(computerError))
      throw new RunComputerFailedError(computerError);
    error = refusal ?? computerError;
    if (refusal && refusal !== computerError) startFailure = computerError;
    computerFailed = !(error instanceof BrowserEgressUnavailableError);
  }
  const message = redactSecrets(
    computerFailed ? computerRunError(error) : userRunError(error),
    ctx.secrets,
  );
  // Reply text the user watched stream in since the last saved message stays in the
  // thread, above the error, instead of vanishing with the live row.
  recordExplicitNoResponse(reply, reply.assistantTurnText);
  const partialText =
    ctx.scripted ||
    ctx.state.handedOff ||
    reply.explicitNoResponse ||
    !runPromotesMidTurnNarration(run.trigger)
      ? ""
      : redactSecrets(
          extractNarrationText(reply.messageSegments, reply.currentTextSegment).text,
          ctx.secrets,
        ).trim();
  const partialReply =
    partialText && !containsSecret(partialText, ctx.secrets)
      ? [{ kind: "text" as const, text: partialText }]
      : [];
  await ctx.settleRunningHelpers();
  const failed = await deps.events.finalizeRun({
    spaceId: run.spaceId,
    threadId: thread.id,
    botId: bot.id,
    runId,
    taskId: run.taskId,
    attemptId: ctx.attempt.id,
    leaseOwner: ctx.workerId,
    leaseFence: ctx.fence,
    outcome: "failed",
    error: message,
    // A fresh run has fresh tool effect keys. Only offer it when this was the first
    // attempt and its model failed, or answered with nothing usable, before any tool
    // could have done work. A refused request or a reply cut at its limit would fail again;
    // an expired sign-in works once renewed.
    retryable:
      run.trigger === "user" &&
      ctx.fence === 1 &&
      !ctx.state.toolStarted &&
      partialReply.length === 0 &&
      (error instanceof TransientModelError ||
        message === MODEL_SIGN_IN_EXPIRED_ERROR ||
        (error instanceof ModelOutputError && normalizeRunError(message).retryMayHelp === true)),
    ...(partialReply.length > 0 ? { partialReply } : {}),
  });
  if (!failed) return;
  const active = model.active;
  const fallback = parseModelFallbackFailure(message);
  const activeFailure = fallback?.backups.findLast(
    (item) =>
      item.status === "failed" &&
      item.provider === active["model.provider"] &&
      item.modelId === active["model.id"],
  );
  const { kind, status } = normalizeRunError(activeFailure?.reason ?? message);
  const failureFields = {
    "run.outcome": "failed",
    "run.failure": error instanceof Error ? error.name : "UnknownFailure",
    ...(kind ? { "run.failureKind": kind } : {}),
    ...(status !== undefined ? { "run.failureStatus": status } : {}),
    "run.toolStarted": ctx.state.toolStarted === true,
    ...active,
  };

  if (
    (error instanceof SandboxProviderAccountError ? error.ownAccount : computerFailed) ||
    (error instanceof BrowserEgressUnavailableError && error.cause === undefined) ||
    error instanceof TransientModelError ||
    error instanceof ModelAccountError ||
    error instanceof ModelOutputError ||
    error instanceof SandboxRateLimitError ||
    error instanceof SandboxAllowanceUsedError
  ) {
    // Provider outages that outlasted retries, provider accounts, plans and model
    // choices the user fixes, unusable model output, the computer provider's own rate limit,
    // a spent computer allowance and a computer awaiting Recover are not server faults; the
    // run error tells the user.
    getLogger().warn("run.failed", {
      ...failureFields,
      reason: message,
      ...(startFailure
        ? { error: sanitizedError(startFailure, (text) => redactSecrets(text, ctx.secrets)) }
        : {}),
    });
  } else {
    getLogger().error(
      "run.failed",
      sanitizedError(error, (text) => redactSecrets(text, ctx.secrets)),
      {
        ...failureFields,
        "error.fingerprint": [
          "run.failed",
          active["model.provider"] || "unknown",
          kind ?? "unclassified",
          String(status ?? "none"),
        ],
        ...requestDetails(error),
      },
    );
  }
  await enqueueSteeringContinuation(deps, failed.continuationRunId);
  if (run.trigger === "bot_message") {
    await returnBotMessageOutcome(
      deps,
      { ...run, sourceMessageId: run.sourceMessageId },
      { id: bot.id, name: bot.name },
      `Could not complete the delegated request: ${message}`,
      "status",
      { failed: true },
    ).catch((returnError) => getLogger().error("bot message failure return", returnError));
  }
  if (run.trigger === BACKGROUND_HELPER_TRIGGER) {
    await returnHelperOutcome(deps, run, { status: "failed", text: message }).catch((returnError) =>
      getLogger().error("background helper failure return", returnError),
    );
  }
  // A refusal of the deployment's own key is the operator's problem, not the user's.
  const refusal =
    run.trigger === "routine" && model.ownCredential ? modelAccountRefusal(error) : undefined;
  // A spent computer allowance or an unusable provider account refuses every run that needs the
  // computer until someone fixes it.
  if (
    run.trigger === "routine" &&
    run.routineId &&
    (refusal ||
      error instanceof SandboxAllowanceUsedError ||
      error instanceof SandboxProviderAccountError)
  ) {
    await backOffRoutineAfterAccountError(
      deps,
      { routineId: run.routineId, userId: run.userId },
      new Date(),
      refusal?.resetAt,
    );
  }
  // A chat continuation answers steering; it does not rerun the scheduled task.
  const retrying = await scheduleRoutineRetry(deps, run, error);
  if (!failed.continuationRunId && !retrying) await finishFailedRun(ctx, message);
  // The user's own model connection failing, a spent allowance or their own computer provider
  // account being refused is theirs to fix; a retry still due gets its chance first. Only the
  // account the person connected pauses a routine: the deployment's own account is not theirs.
  if (
    run.trigger === "routine" &&
    run.routineId &&
    !retrying &&
    ((model.ownCredential &&
      (error instanceof TransientModelError ||
        error instanceof ModelAccountError ||
        error instanceof ModelOutputError)) ||
      error instanceof SandboxAllowanceUsedError ||
      message === MODEL_CREDITS_EXHAUSTED_ERROR ||
      (error instanceof SandboxProviderAccountError && error.ownAccount) ||
      error instanceof SandboxDiskTooLargeError ||
      computerNeedsRecovery(error))
  ) {
    await pauseRoutineAfterRepeatedFailures(deps, {
      routineId: run.routineId,
      userId: run.userId,
      spaceId: run.spaceId,
      botId: bot.id,
    });
  }
}

export async function finishFailedRun(ctx: RunContext, message: string) {
  const { deps, run, bot, thread } = ctx;
  // Nobody asked for a check-in, so its failure is not news to the user.
  if (runSendsFinishNotification(run.trigger) && !isStrategicInitiativeRun(run)) {
    await notifyRun(deps, run, {
      kind: "failure",
      title: `${displayName(bot.name, "Bot")} failed`,
      body: message,
      botId: bot.id,
      threadId: thread.id,
    });
  }
  // The failure notification reads the routine's own preference, even on its last run.
  if (run.trigger === "routine") await deleteEndedRoutine(deps, run);
}
