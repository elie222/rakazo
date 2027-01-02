import { createHash } from "node:crypto";
import type { ComputerRef } from "@rakazo/adapter-kit";
import {
  COMPUTER_DAMAGED_ERROR,
  COMPUTER_MEMORY_FULL_ERROR,
  COMPUTER_OWN_ACCOUNT_ERROR,
  COMPUTER_PROVIDER_UNAVAILABLE_ERROR,
  COMPUTER_RATE_LIMIT_ERROR,
  COMPUTER_RECOVERY_REQUIRED_ERROR,
  COMPUTER_START_FAILED_ERROR,
  COMPUTER_UNRESPONSIVE_ERROR,
  isComputerAllowanceUsed,
} from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { hasActiveComputerControl } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { computerIdleSleepEnabled, providerKeepsHome } from "../../computers/computer-idle.js";
import {
  ComputerRecoveryRequiredError,
  toComputerRef,
} from "../../computers/computer-lifecycle.js";
import { isSandboxDamagedError } from "../../computers/sandbox/sandbox-errors.js";
import { sandboxKindCapabilities } from "../../computers/sandbox/sandbox-kind-capabilities.js";
import { workspaceSaveTimeoutMs } from "../../storage/workspace-save-policy.js";
import type { RunHold } from "../lifecycle/run-attempt.js";
import type { RunContext } from "./run-context.js";

/** Bind a resumed save to the original guest without putting its provider reference in the turn. */
export function workspaceSaveTarget(id: string, ref: ComputerRef) {
  return createHash("sha256")
    .update(JSON.stringify([id, ref.kind, ref.providerRef]))
    .digest("hex");
}

const COMPUTER_RUN_ERRORS = new Set([
  COMPUTER_RATE_LIMIT_ERROR,
  COMPUTER_PROVIDER_UNAVAILABLE_ERROR,
  COMPUTER_OWN_ACCOUNT_ERROR,
  COMPUTER_UNRESPONSIVE_ERROR,
  COMPUTER_START_FAILED_ERROR,
  COMPUTER_MEMORY_FULL_ERROR,
]);

/** The computer cannot be used until its owner recovers it, so trying again cannot help. */
export function computerNeedsRecovery(error: unknown): boolean {
  if (error instanceof ComputerRecoveryRequiredError || isSandboxDamagedError(error)) return true;
  return error instanceof AggregateError && error.errors.some(computerNeedsRecovery);
}

/** What a run says when its computer failed, so the failure is never taken for the model's. */
export function computerRunError(error: unknown): string {
  if (error instanceof ComputerRecoveryRequiredError) return COMPUTER_RECOVERY_REQUIRED_ERROR;
  if (computerNeedsRecovery(error)) return COMPUTER_DAMAGED_ERROR;
  const message = error instanceof Error ? error.message : "";
  return COMPUTER_RUN_ERRORS.has(message) || isComputerAllowanceUsed(message)
    ? message
    : COMPUTER_START_FAILED_ERROR;
}

/** The run's computer failed to start; setup tries again, under the computer's own message. */
export class RunComputerFailedError extends Error {
  constructor(readonly computerError: unknown) {
    super(computerRunError(computerError), { cause: computerError });
    this.name = "RunComputerFailedError";
  }
}

const CONCURRENT_COMPUTER_TOOLS = new Set([
  "shell",
  "read_file",
  "write_file",
  "list_files",
  "attach_file",
  "render_plot",
]);

/**
 * Whether accessing the bot's computer for this reason/tool requires the exclusive
 * computer_execution_leases screen lock.
 *
 * Plain shell and workspace file tools do not share a single desktop display or browser
 * session, so concurrent chat and routine runs can execute them without serializing behind
 * each other. GUI, browser, takeover, and unknown tools still acquire the exclusive lease.
 */
export function computerNeedsExclusiveLease(
  reason: "tool" | "takeover" | "script",
  tool?: string,
): boolean {
  if (reason === "takeover") return true;
  if (reason === "script") return false;
  return !tool || !CONCURRENT_COMPUTER_TOOLS.has(tool);
}

/**
 * A run's computer, started the first time a tool needs it.
 *
 * Remote computers bill while they run, so a run that never touches its computer must not
 * create or resume one. A failed start is kept: every later use rethrows it as a setup failure.
 */
export function lazyRunComputer(start: () => Promise<ComputerRef>, onFailure?: () => void) {
  let started: Promise<ComputerRef> | undefined;
  let ready: ComputerRef | undefined;
  let failed = false;
  let failure: unknown;
  return {
    get(): Promise<ComputerRef> {
      started ??= start().then(
        (computer) => {
          ready = computer;
          return computer;
        },
        (error: unknown) => {
          failed = true;
          failure = error;
          onFailure?.();
          throw error;
        },
      );
      return started;
    },
    /** The computer if a tool already started it. */
    get ready(): ComputerRef | undefined {
      return ready;
    },
    get failed(): boolean {
      return failed;
    },
    throwIfFailed(): void {
      if (failed) throw failure;
    },
  };
}

/** Resume a pending save without waking the computer or taking a user's screen. */
export async function runningComputerForSave(prisma: Pick<PrismaClient, "computer">, id: string) {
  const current = await prisma.computer.findUnique({
    where: { id },
    select: {
      state: true,
      providerRef: true,
      kind: true,
      homeKey: true,
      controlHolder: true,
      controlLeaseId: true,
      controlLeaseExpiresAt: true,
    },
  });
  if (current?.state === "running" && current.providerRef && !hasActiveComputerControl(current))
    return toComputerRef(current);
}

export function replySaveTimeout(home: RunContext["deps"]["home"]) {
  return workspaceSaveTimeoutMs(home.saveLimits?.maxBytes);
}

export async function handbackSaveTarget(ctx: RunContext) {
  const ref = ctx.computer.lazy.ready;
  const checkpoint = ctx.computer.checkpoint;
  if (!checkpoint.hasLocalChanges()) return checkpoint.pendingTarget();
  if (
    ref &&
    computerIdleSleepEnabled() &&
    sandboxKindCapabilities(ref.kind).serverHomeMount === "never" &&
    (await bestEffort("run.check_home_persistence", providerKeepsHome(ctx.deps.sandbox, ref)))
  )
    return workspaceSaveTarget(ctx.computer.stored.id, ref);
  return undefined;
}

export function saveSignal(signal: AbortSignal, hold: RunHold) {
  return hold.lease.completed ? deadlineSignal(replySaveTimeout(hold.deps.home), signal) : signal;
}
