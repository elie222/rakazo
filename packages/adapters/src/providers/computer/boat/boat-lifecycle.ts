import { setTimeout as delay } from "node:timers/promises";
import type { Sandbox as BoatMachine, SandboxStateEnum, SandboxTypeEnum } from "@boatdev/sdk";
import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import {
  SandboxDiskTooLargeError,
  SandboxSizeUnavailableError,
  SandboxSnapshotPendingError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
} from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { deadlineSignal, retry } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { BoatSandboxSdk } from "./boat-client.js";
import { boatSandboxGone, nextPoll } from "./boat-client.js";
import { boatComputerSize, boatMachineType } from "./boat-computer.js";
import {
  BoatApiError,
  boatResumeInProgress,
  boatRetryAfterMs,
  boatRetryableRefusal,
} from "./boat-errors.js";

const SNAPSHOT_STOP_TTL_SECONDS = 60;
const BOAT_READY_TIMEOUT_MS = 5 * 60_000;
const BOAT_RECOVER_POLL_MAX_MS = 15_000;
const BOAT_RESTORE_RETRY_MS = 1_000;
export const BOAT_TTL_SECONDS = 2 * 60 * 60;
export const RUNNABLE_STATES: ReadonlySet<SandboxStateEnum> = new Set<SandboxStateEnum>([
  "ready",
  "idle",
  "running",
]);
/** Boat's non-final stop statuses: the guest may still answer while its stop keeps retrying. */
export function boatStopInProgress(sandbox: Pick<BoatMachine, "stop">): boolean {
  return sandbox.stop?.status === "pending" || sandbox.stop?.status === "failing";
}

// Boat persists the attempt time across workers. Do not start another five-minute
// wait for the same snapshot. A newer retry never extends this caller's deadline.
function snapshotWaitExpired(sandbox: BoatMachine, deadline: number): boolean {
  if (
    sandbox.lastSnapshotStatus !== "in_progress" ||
    !(
      sandbox.state === "archiving" ||
      (RUNNABLE_STATES.has(sandbox.state) && boatStopInProgress(sandbox))
    )
  )
    return false;
  const attempt = Math.max(
    sandbox.lastSnapshotAttemptAt?.getTime() ?? 0,
    boatStopInProgress(sandbox) ? (sandbox.stop?.requestedAt?.getTime() ?? 0) : 0,
  );
  return Date.now() >= Math.min(deadline, attempt ? attempt + BOAT_READY_TIMEOUT_MS : deadline);
}

const BOAT_NOT_RUNNING_CODES = new Set([
  "sandbox_not_ready",
  "machine_not_running",
  "sandbox_resuming",
]);
const BOAT_RECOVER_WAIT_CODES = new Set([
  "sandbox_is_reachable",
  "too_soon",
  "recover_unsupported",
  "reset_failed",
]);

/** A sandbox a call works on, with what that call wakes it at if it finds it stopped. */
export type BoatTarget = Pick<ComputerRef, "startSize" | "trial"> & {
  id: string;
  devType?: SandboxTypeEnum;
  devTtlSeconds?: number;
};

export class BoatLifecycle {
  constructor(private readonly client: BoatSandboxSdk) {}
  private readonly renewals = new Map<string, Promise<void>>();

  async renewDevCommand(id: string, ttlSeconds: number, current?: BoatMachine) {
    const sandbox =
      current ??
      (await this.client.get({ sandboxId: id }, { signal: AbortSignal.timeout(10_000) })).sandbox;
    if (boatStopInProgress(sandbox) || !RUNNABLE_STATES.has(sandbox.state)) return;
    if (
      sandbox.archiveAfter &&
      sandbox.archiveAfter.getTime() - Date.now() > ttlSeconds * 1000 * 0.75
    )
      return;
    await this.extendDeadline(id, "dev_execution", sandbox.archiveAfter ?? undefined, ttlSeconds);
  }

  extendDeadline(
    sandboxId: string,
    reason: "heartbeat" | "execution" | "dev_execution",
    previous?: Date,
    ttlSeconds = BOAT_TTL_SECONDS,
  ) {
    const pending = this.renewals.get(sandboxId);
    if (pending) return pending;
    const log = getLogger().child({
      provider: "boat",
      "sandbox.id": sandboxId,
      reason,
      // The caller’s log context can override reason with the source of the wake.
      renewalReason: reason,
      previousDeadline: previous?.toISOString(),
      ttlSeconds,
    });
    const renew = async () => {
      const signal = AbortSignal.timeout(10_000);
      // Execution already checked the live stop state. A separate heartbeat can
      // arrive from a different worker after the stop deadline was shortened.
      if (reason === "heartbeat") {
        const { sandbox } = await this.client.get({ sandboxId }, { signal });
        if (boatStopInProgress(sandbox) || !RUNNABLE_STATES.has(sandbox.state)) return;
      }
      const { sandbox } = await this.client.update(
        { sandboxId, updateSandboxRequest: { ttlSeconds } },
        { signal },
      );
      log.info("sandbox.deadline", {
        outcome: "renewed",
        archiveAfter: sandbox.archiveAfter?.toISOString(),
        state: sandbox.state,
      });
    };
    const renewal = renew()
      .catch((error: unknown) => {
        log.warn("sandbox.deadline", { outcome: "failed", error });
        throw error;
      })
      .finally(() => this.renewals.delete(sandboxId));
    this.renewals.set(sandboxId, renewal);
    return renewal;
  }

  /**
   * Waits until the sandbox can run commands, resuming or recovering it on the way. Throws a
   * gone error when Boat cannot bring it back, so the caller replaces it from its checkpoint.
   * Returns the confirmed size and whether this call started it.
   *
   * A sandbox in `error` follows Boat's documented order: recover it and wait for it to answer;
   * if it still does not, force-stop it to its last good snapshot and resume that. It is gone
   * instead when it has no snapshot, or when the caller's saved workspace is at least as new,
   * since a replacement restores that save in full. Only reconnects that allow replacement may roll back,
   * before anything runs on the sandbox; elsewhere it is reported unavailable until then. On
   * reconnect, only a verified disk fenced for restore can supply files for a newer save.
   *
   * A stopped or lost machine resumes at the reconnect's type, or else at `startType`. Outside a
   * reconnect a type Boat refuses is dropped and it resumes at the one it has.
   */
  async ensureRunnable(
    id: string,
    signal?: AbortSignal,
    reconnect?: {
      savedAt?: Date;
      resumeOnly?: boolean;
      type?: SandboxTypeEnum;
      beginWorkspaceRestore?: () => Promise<void>;
    },
    startType?: SandboxTypeEnum,
    ttlSeconds?: number,
  ): Promise<{ started: boolean; size?: ComputerSize }> {
    const timings = { statusReads: 0, statusReadMs: 0, resumeMs: 0, pollDelayMs: 0 };
    const logWait = sandboxWaitLog(id, "start", { timings });
    const read = async () => {
      const reading = Date.now();
      const { sandbox } = await this.client.get({ sandboxId: id }, { signal });
      timings.statusReads++;
      timings.statusReadMs += Date.now() - reading;
      return sandbox;
    };
    let resumed: BoatMachine | undefined;
    const resume = async () => {
      const resuming = Date.now();
      resumed = await this.resumeAt(id, signal, reconnect, startType, ttlSeconds);
      timings.resumeMs += Date.now() - resuming;
    };
    const gone = (sandbox: BoatMachine, reason: string) => {
      if (reason === "checkpoint_newer")
        getLogger().info("sandbox.restore_source", {
          provider: "boat",
          "sandbox.id": id,
          source: "workspace",
          reason,
          savedAt: reconnect?.savedAt?.toISOString(),
          snapshotCompletedAt: sandbox.snapshotCompletedAt?.toISOString(),
          lastSnapshotStatus: sandbox.lastSnapshotStatus,
          stopForced: sandbox.stop?.forced,
        });
      logRecovery("gone", reason);
      const error = boatSandboxGone(id);
      logWait(sandbox, "failed", error);
      return error;
    };
    let deadline = Date.now() + BOAT_READY_TIMEOUT_MS;
    let started = false;
    let recovering = false;
    let forced = false;
    let pause = 500;
    while (true) {
      if (signal?.aborted) {
        throw signal.reason ?? new Error("Boat preparation aborted");
      }
      const sandbox = resumed ?? (await read());
      resumed = undefined;
      // Commands do not cancel a pending stop. Only reconnect must wait before reusing the guest.
      if (RUNNABLE_STATES.has(sandbox.state) && !(reconnect && boatStopInProgress(sandbox))) {
        if (started)
          getLogger().info("sandbox.deadline", {
            provider: "boat",
            "sandbox.id": id,
            outcome: "started",
            archiveAfter: sandbox.archiveAfter?.toISOString(),
            ttlSeconds: sandbox.ttlSeconds,
          });
        if (ttlSeconds)
          await bestEffort(
            "renew active dev sandbox",
            this.renewDevCommand(id, ttlSeconds, sandbox),
          );
        logWait(sandbox, "completed");
        if (recovering) logRecovery(forced ? "resumed" : "answered");
        return { started, size: boatComputerSize(sandbox.type) };
      }
      // `cancelled` is terminal, and a stopped sandbox whose data Boat deleted cannot resume.
      if (sandbox.state === "cancelled" || sandbox.dataExpiredAt)
        throw gone(sandbox, sandbox.dataExpiredAt ? "data_expired" : "cancelled");
      if (snapshotWaitExpired(sandbox, deadline)) {
        const error = new SandboxSnapshotPendingError();
        logWait(sandbox, "failed", error);
        throw error;
      }
      const snapshotAt = sandbox.snapshotCompletedAt;
      if (sandbox.state === "archived" && !started) {
        if (reconnect?.resumeOnly && sandbox.stop?.forced) throw gone(sandbox, "forced_rollback");
        // A stop forced past a failing save, or one whose last save failed, keeps an older
        // snapshot than the workspace the caller saved since; that save wins.
        if (reconnect?.savedAt && snapshotAt && reconnect.savedAt > snapshotAt) {
          if (
            !reconnect.beginWorkspaceRestore ||
            sandbox.lastSnapshotStatus !== "completed" ||
            !sandbox.snapshotVerifiedAt ||
            sandbox.snapshotVerifiedAt < snapshotAt ||
            sandbox.stop?.forced
          )
            throw gone(sandbox, "checkpoint_newer");
          await reconnect.beginWorkspaceRestore();
          getLogger().info("sandbox.restore_source", {
            provider: "boat",
            "sandbox.id": id,
            source: "verified_base",
            reason: "checkpoint_newer",
            savedAt: reconnect.savedAt.toISOString(),
            snapshotCompletedAt: snapshotAt.toISOString(),
          });
        }
      }
      if (Date.now() < deadline) logWait(sandbox);
      if (sandbox.state === "archived" && !started) {
        await resume();
        started = true;
      } else if (sandbox.state === "error" && !recovering) {
        logRecovery("wait", await this.recover(id, signal, resume));
        recovering = started = true;
      }
      // A completed resume can include the live machine. Reuse the normal readiness path.
      if (resumed) continue;
      if (Date.now() >= deadline) {
        if (sandbox.state !== "error") {
          const error = new SandboxUnavailableError({
            cause: new Error(`Boat ${id} did not become ready`),
          });
          logWait(sandbox, "failed", error);
          throw error;
        }
        if (forced || !snapshotAt) {
          throw gone(sandbox, forced ? "resume_failed" : "no_snapshot");
        }
        if (!reconnect || reconnect.resumeOnly) {
          logRecovery("deferred");
          const error = new SandboxUnavailableError({
            cause: new Error(`Boat ${id} is not answering`),
          });
          logWait(sandbox, "failed", error);
          throw error;
        }
        if (reconnect.savedAt && reconnect.savedAt >= snapshotAt) {
          throw gone(sandbox, "checkpoint_newer");
        }
        // Read just now and still not answering, so the stop cannot cut off live work.
        logRecovery("force_stop");
        logWait(sandbox, "force_stop");
        await this.client.stop({ sandboxId: id, stopRequest: { force: true } }, { signal });
        forced = true;
        started = false;
        deadline = Date.now() + BOAT_READY_TIMEOUT_MS;
      }
      // A recovering machine usually answers within 1-2 minutes; back off further while it reboots.
      pause = nextPoll(pause, sandbox.state === "error" ? BOAT_RECOVER_POLL_MAX_MS : undefined);
      const waiting = Date.now();
      await pollDelay(pause, signal);
      timings.pollDelayMs += Date.now() - waiting;
    }
  }

  /**
   * Boat archives a sandbox by itself when its TTL runs out, and then refuses work with
   * `sandbox_not_ready` without running it; a machine that stopped underneath it answers
   * `machine_not_running`, and one still waking answers `sandbox_resuming`. Wake or recover
   * it and try once more. A sandbox that just started can refuse work it never ran while it
   * restores its disk; that work is sent again until it becomes ready.
   */
  async whenRunnable<Result>(
    sandbox: BoatTarget,
    signal: AbortSignal | undefined,
    call: () => Promise<Result>,
  ): Promise<Result> {
    const deadline = Date.now() + BOAT_READY_TIMEOUT_MS;
    const send = () => {
      let tried = false;
      let lastRefusal: unknown;
      return retry(
        () => {
          if (tried && Date.now() >= deadline) throw lastRefusal;
          tried = true;
          return call();
        },
        {
          attempts: Number.POSITIVE_INFINITY,
          delayMs: (_attempt, error) => restoreRetryDelayMs(error),
          delay: waitWithSignal,
          signal,
          retryable: (error) => {
            if (notRunning(error) || !boatRetryableRefusal(error)) return false;
            lastRefusal = error;
            return Date.now() + restoreRetryDelayMs(error) < deadline;
          },
        },
      );
    };
    try {
      return await send();
    } catch (error) {
      if (!notRunning(error)) {
        if (error instanceof BoatApiError && error.retryable) {
          throw new SandboxUnavailableError({ cause: error });
        }
        throw error;
      }
      await this.wake(sandbox, signal);
      try {
        return await send();
      } catch (retryError) {
        // Boat reported the machine up, then refused again; a later attempt finds it settled.
        if (
          notRunning(retryError) ||
          (retryError instanceof BoatApiError && retryError.retryable)
        ) {
          throw new SandboxUnavailableError({ cause: retryError });
        }
        throw retryError;
      }
    }
  }

  /** Brings the sandbox up for a call, at the call's size if it has to start it. */
  async wake(sandbox: BoatTarget, signal: AbortSignal | undefined): Promise<void> {
    const type = sandbox.devType ?? boatMachineType(sandbox.startSize, sandbox.trial);
    await this.ensureRunnable(sandbox.id, signal, undefined, type, sandbox.devTtlSeconds);
  }

  /** A reconnect handles a refused type itself, so it can report that it started at another. */
  private async resumeAt(
    id: string,
    signal: AbortSignal | undefined,
    reconnect: { type?: SandboxTypeEnum } | undefined,
    startType: SandboxTypeEnum | undefined,
    ttlSeconds?: number,
  ): Promise<BoatMachine | undefined> {
    if (reconnect) return this.resume(id, signal, reconnect.type, ttlSeconds);
    try {
      return await this.resume(id, signal, startType, ttlSeconds);
    } catch (error) {
      if (!startType || !(error instanceof SandboxSizeUnavailableError)) throw error;
      getLogger().warn("sandbox.size_unavailable", {
        provider: "boat",
        size: boatComputerSize(startType),
        reason: error.reason,
      });
      return this.resume(id, signal, undefined, ttlSeconds);
    }
  }

  private async resume(
    id: string,
    signal?: AbortSignal,
    type?: SandboxTypeEnum,
    ttlSeconds = BOAT_TTL_SECONDS,
  ): Promise<BoatMachine | undefined> {
    try {
      const result = await this.client.resume(
        {
          sandboxId: id,
          resumeRequest: { noEnv: true, ttlSeconds, ...(type ? { type } : {}) },
        },
        { signal },
      );
      const machine = result.sandbox;
      if (
        result.ok &&
        machine?.id === id &&
        RUNNABLE_STATES.has(machine.state) &&
        !boatStopInProgress(machine) &&
        !machine.dataExpiredAt
      )
        return machine;
    } catch (error) {
      // Another job's resume is already bringing it up; the caller waits for that one.
      if (!boatResumeInProgress(error)) throw boatSizeError(error);
    }
  }

  /**
   * Boat's documented way out of the `error` state: power-cycle the machine, or resume. Returns
   * Boat's reason when it refused and the caller can only wait for the sandbox to answer.
   */
  private async recover(
    id: string,
    signal: AbortSignal | undefined,
    resume: () => Promise<void>,
  ): Promise<string | undefined> {
    try {
      await this.client.recover({ sandboxId: id }, { signal });
    } catch (error) {
      if (!(error instanceof BoatApiError) || error.response.status !== 409) throw error;
      if (error.code === "no_machine") {
        await resume();
        return error.code;
      }
      // Already answering again, or an earlier recover is still running. A machine Boat cannot
      // power-cycle, or whose power-cycle failed, can still answer again by itself.
      if (error.code && BOAT_RECOVER_WAIT_CODES.has(error.code)) return error.code;
      throw error;
    }
  }

  // Only a stop caller can shorten the deadline. A reconnect must never
  // change it. Auto-stop leaves the provider responsible for saving the disk.
  private async boundPendingStop(sandbox: BoatMachine, signal: AbortSignal) {
    if (!RUNNABLE_STATES.has(sandbox.state)) return;
    const deadline = sandbox.archiveAfter?.getTime();
    const now = Date.now();
    const log = getLogger().child({ provider: "boat", "sandbox.id": sandbox.id });
    if (deadline !== undefined && deadline <= now + SNAPSHOT_STOP_TTL_SECONDS * 1000) {
      if (deadline <= now) log.error("sandbox.stop_overdue", new SandboxSnapshotPendingError());
      return;
    }
    try {
      const result = await this.client.update(
        { sandboxId: sandbox.id, updateSandboxRequest: { ttlSeconds: SNAPSHOT_STOP_TTL_SECONDS } },
        { signal: deadlineSignal(10_000, signal) },
      );
      if (
        RUNNABLE_STATES.has(result.sandbox.state) &&
        (!result.sandbox.archiveAfter ||
          result.sandbox.archiveAfter.getTime() >
            Date.now() + (SNAPSHOT_STOP_TTL_SECONDS + 5) * 1000)
      ) {
        log.error("sandbox.stop_deadline_failed", new SandboxSnapshotPendingError());
        return;
      }
      log.info("sandbox.deadline", {
        outcome: "stop_requested",
        archiveAfter: result.sandbox.archiveAfter?.toISOString(),
      });
    } catch (error) {
      // A refused deadline must not turn a pending save into a forced stop.
      log.error("sandbox.stop_deadline_failed", error);
    }
  }

  async waitForArchive(
    initial: BoatMachine,
    context: AdapterContext,
    onWait?: (sandbox: BoatMachine) => Promise<void>,
  ): Promise<BoatMachine> {
    const id = initial.id;
    const logWait = sandboxWaitLog(id, "stop", { initial });
    const deadline = Date.now() + BOAT_READY_TIMEOUT_MS;
    for (let pause = 1_000; ; pause = nextPoll(pause)) {
      if (context.signal.aborted) throw context.signal.reason ?? new Error("Boat wait aborted");
      const response = await this.client.get({ sandboxId: id }, { signal: context.signal });
      if (response.sandbox.state === "archived") {
        logWait(response.sandbox, "completed");
        return response.sandbox;
      }
      if (response.sandbox.state === "error") {
        const error = new Error(`Boat ${id} entered the error state`);
        logWait(response.sandbox, "failed", error);
        throw error;
      }
      if (snapshotWaitExpired(response.sandbox, deadline)) {
        await this.boundPendingStop(response.sandbox, context.signal);
        const error = new SandboxSnapshotPendingError();
        logWait(response.sandbox, "failed", error);
        throw error;
      }
      if (Date.now() < deadline) logWait(response.sandbox);
      await onWait?.(response.sandbox);
      // A transition Boat has not finished in time is a delay on its side; the caller retries.
      if (Date.now() >= deadline) {
        const error = new SandboxUnresponsiveError(`Boat ${id} did not reach archived`);
        logWait(response.sandbox, "failed", error);
        throw error;
      }
      await pollDelay(pause, context.signal);
    }
  }
}

/** Each step of bringing back a sandbox that stopped answering; none is a failure by itself. */
export function logRecovery(
  step: "wait" | "answered" | "deferred" | "force_stop" | "resumed" | "gone",
  reason?: string,
): void {
  getLogger().warn("sandbox.recover", { provider: "boat", step, ...(reason ? { reason } : {}) });
}

/** State changes only, never each poll. Keep provider responses and stop errors out of logs. */
function sandboxWaitLog(
  id: string,
  operation: "start" | "stop",
  { initial, timings }: { initial?: BoatMachine; timings?: Record<string, number> },
) {
  const startedAt = Date.now();
  let previous: string | undefined;
  return (
    sandbox: BoatMachine,
    outcome: "waiting" | "completed" | "failed" | "force_stop" = "waiting",
    error?: Error,
  ) => {
    if (
      outcome === "completed" &&
      previous === undefined &&
      (!initial || initial.state === "archived")
    )
      return;
    const state = {
      state: sandbox.state,
      archiveAfter: sandbox.archiveAfter?.toISOString() ?? null,
      stoppedAt: sandbox.stoppedAt?.toISOString() ?? null,
      hydrated: sandbox.hydrated ?? null,
      lastSnapshotStatus: sandbox.lastSnapshotStatus ?? null,
      stopStatus: sandbox.stop?.status ?? null,
      stopForced: sandbox.stop?.forced ?? null,
      snapshotVerifiedAt: sandbox.snapshotVerifiedAt?.toISOString() ?? null,
      // Never log the free-form provider error (it can include user paths).
      stopReportedError: Boolean(sandbox.stop?.error),

      snapshotCompletedAt: sandbox.snapshotCompletedAt?.toISOString() ?? null,
      lastSnapshotAttemptAt: sandbox.lastSnapshotAttemptAt?.toISOString() ?? null,
      stopRequestedAt: sandbox.stop?.requestedAt?.toISOString() ?? null,
      stopLastAttemptAt: sandbox.stop?.lastAttemptAt?.toISOString() ?? null,
    };
    const signature = JSON.stringify(state);
    if (outcome === "waiting" && signature === previous) return;
    previous = signature;
    const bindings = {
      provider: "boat",
      "sandbox.id": id,
      operation,
      ...(initial && {
        previousSnapshotCompletedAt: initial.snapshotCompletedAt?.toISOString() ?? null,
      }),
      outcome,
      durationMs: Date.now() - startedAt,
      ...timings,
      ...state,
    };
    if (error) {
      // A background caller may retry this wait; only its operation boundary knows it failed.
      getLogger().warn("sandbox.wait", {
        ...bindings,
        error,
      });
    } else {
      getLogger().info("sandbox.wait", bindings);
    }
  };
}

export function notRunning(error: unknown): error is BoatApiError {
  return error instanceof BoatApiError && BOAT_NOT_RUNNING_CODES.has(error.code ?? "");
}

function restoreRetryDelayMs(error: unknown): number {
  return Math.max(boatRetryAfterMs(error) ?? 0, BOAT_RESTORE_RETRY_MS);
}

// Poll cancellation rejects with Node's AbortError. Retry delays preserve the caller's reason.
export function pollDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal });
}

/** Preserves the caller's exact abort reason instead of Node's generic AbortError wrapper. */
export async function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw error;
  }
}

/** Boat refusing a machine type becomes the neutral size error; anything else is unchanged. */
export function boatSizeError(error: unknown): unknown {
  if (!(error instanceof BoatApiError)) return error;
  if (error.code === "machine_class_plan_required") {
    return new SandboxSizeUnavailableError("not_offered", { cause: error });
  }
  if (error.code === "type_too_small") {
    return new SandboxSizeUnavailableError("too_small", { cause: error });
  }
  if (error.code === "resume_failed" && /\bdoes not fit any available\b/i.test(error.message)) {
    return new SandboxDiskTooLargeError({ cause: error });
  }
  return error;
}
