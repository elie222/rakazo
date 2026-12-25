import type { BackupGroup } from "@rakazo/contracts";
import {
  COMPUTER_ALLOWANCE_USED_ERROR,
  COMPUTER_DAMAGED_ERROR,
  COMPUTER_DISK_TOO_LARGE_ERROR,
  COMPUTER_OWN_ACCOUNT_ERROR,
  COMPUTER_PROVIDER_UNAVAILABLE_ERROR,
  COMPUTER_RATE_LIMIT_ERROR,
  COMPUTER_START_FAILED_ERROR,
} from "@rakazo/contracts";
import type { ComputerRef } from "./computers.js";

/** The sandbox provider refused the request because an account rate limit or quota was hit. */
export class SandboxRateLimitError extends Error {
  readonly code = "SANDBOX_RATE_LIMITED";
  /** How long the provider asked to wait before trying again, when it said. */
  readonly retryAfterMs: number | undefined;
  constructor(options?: { cause?: unknown; retryAfterMs?: number }) {
    super(COMPUTER_RATE_LIMIT_ERROR, options);
    this.name = "SandboxRateLimitError";
    this.retryAfterMs = options?.retryAfterMs;
  }
}

/**
 * The sandbox supervisor refused a page browser request while parsing it, before anything was
 * sent to the computer, so nothing ran. It is the only refusal that proves that.
 */
export const INVALID_BROWSER_REQUEST = "invalid_browser_request";
export class SandboxRequestRejectedError extends Error {
  readonly code = INVALID_BROWSER_REQUEST;
  constructor() {
    super("The page browser could not accept this request, so nothing was done.");
    this.name = "SandboxRequestRejectedError";
  }
}

/** The organization spent this month's computer allowance, so no computer that bills starts. */
export class SandboxAllowanceUsedError extends Error {
  readonly code = "SANDBOX_ALLOWANCE_USED";
  constructor() {
    super(COMPUTER_ALLOWANCE_USED_ERROR);
    this.name = "SandboxAllowanceUsedError";
  }
}

/**
 * The provider could not be reached, failed on its side, or gave up waiting for the sandbox to
 * answer. It is not resent; background work skips this attempt and tries again later.
 */
export class SandboxUnresponsiveError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SandboxUnresponsiveError";
  }
}

/**
 * The provider account refused the request, for example because it is unpaid. Only the operator
 * can fix the deployment's own, so users get a neutral message and the cause stays in the logs.
 * With `ownAccount` it is the account the person connected, and the message says so.
 */
export class SandboxProviderAccountError extends SandboxUnresponsiveError {
  readonly code = "SANDBOX_PROVIDER_ACCOUNT";
  readonly ownAccount: boolean;
  constructor(options?: { cause?: unknown; ownAccount?: boolean }) {
    const ownAccount = options?.ownAccount ?? false;
    super(ownAccount ? COMPUTER_OWN_ACCOUNT_ERROR : COMPUTER_PROVIDER_UNAVAILABLE_ERROR, options);
    this.ownAccount = ownAccount;
    this.name = "SandboxProviderAccountError";
  }
}

/** The provider accepted the start but did not bring the computer up in time; a retry may work. */
export class SandboxUnavailableError extends Error {
  readonly code = "SANDBOX_UNAVAILABLE";
  constructor(options?: { cause?: unknown }) {
    super(COMPUTER_START_FAILED_ERROR, options);
    this.name = "SandboxUnavailableError";
  }
}

/** A provider is still saving the disk. A timeout is not permission to discard that save. */
export class SandboxSnapshotPendingError extends SandboxUnavailableError {
  constructor() {
    super();
    this.name = "SandboxSnapshotPendingError";
  }
}

/**
 * Setting up a computer failed and removing it failed too, so it may still exist. The
 * caller keeps the ref until cleanup succeeds.
 */
export class SandboxProvisionCleanupError extends AggregateError {
  constructor(
    readonly ref: ComputerRef,
    cause: unknown,
    cleanupError: unknown,
  ) {
    super([cause, cleanupError], "Computer setup failed and its sandbox could not be removed", {
      cause,
    });
    this.name = "SandboxProvisionCleanupError";
  }
}

/**
 * The command's working directory does not exist on the computer, so nothing ran. `workspace`
 * is the workspace root as commands on that computer see it.
 */
export class SandboxCwdMissingError extends Error {
  readonly code = "SANDBOX_CWD_MISSING";
  constructor(
    readonly workspace: string,
    options?: { cause?: unknown },
  ) {
    super("The working directory does not exist", options);
    this.name = "SandboxCwdMissingError";
  }
}

/**
 * The provider is down, slow, or limiting requests. Work waits and tries again, so it is logged
 * as a warning; the operator's own account refusing requests is still reported.
 */
export function isSandboxProviderOutage(error: unknown): error is Error {
  return (
    (error instanceof SandboxUnresponsiveError &&
      !(error instanceof SandboxProviderAccountError)) ||
    error instanceof SandboxUnavailableError ||
    error instanceof SandboxRateLimitError
  );
}

/** A computer's workspace is over the size or file count a save allows, so it is not saved. */
export class WorkspaceTooLargeError extends Error {
  readonly code = "WORKSPACE_TOO_LARGE";
  constructor(
    readonly limit: "bytes" | "files",
    readonly selected?: { bytes: number; files: number; groups?: BackupGroup[] },
  ) {
    super(
      limit === "bytes"
        ? "The computer's files are too large to save"
        : "The computer has too many files to save",
    );
    this.name = "WorkspaceTooLargeError";
  }
}

/**
 * The computer's own disk failed its save: full, unreadable, or too slow to archive. The files
 * are not saved; a provider that keeps the disk still has them.
 */
export class WorkspaceSaveFailedError extends Error {
  readonly code = "WORKSPACE_SAVE_FAILED";
  constructor(
    readonly reason: "disk_full" | "disk_error" | "timed_out" | "unreadable",
    options?: { cause?: unknown },
  ) {
    super("The computer's files could not be saved", options);
    this.name = "WorkspaceSaveFailedError";
  }
}

/**
 * The computer is up but its system can no longer start programs, so nothing on it can run or
 * be saved. Waiting does not fix it; Recover rebuilds the computer from its last save.
 */
export class SandboxDamagedError extends Error {
  readonly code = "SANDBOX_DAMAGED";
  constructor(options?: { cause?: unknown }) {
    super(COMPUTER_DAMAGED_ERROR, options);
    this.name = "SandboxDamagedError";
  }
}

/**
 * The stopped computer's disk outgrew every machine the provider can start it on, so it cannot
 * start again, now or later. Recover replaces it from its last save.
 */
export class SandboxDiskTooLargeError extends Error {
  readonly code = "SANDBOX_DISK_TOO_LARGE";
  constructor(options?: { cause?: unknown }) {
    super(COMPUTER_DISK_TOO_LARGE_ERROR, options);
    this.name = "SandboxDiskTooLargeError";
  }
}

/**
 * The provider would not start the computer at the size asked for: the operator's account does
 * not offer it, or the computer's files would not fit a smaller one. The computer is unchanged.
 */
export class SandboxSizeUnavailableError extends Error {
  readonly code = "SANDBOX_SIZE_UNAVAILABLE";
  constructor(
    readonly reason: "not_offered" | "too_small",
    options?: { cause?: unknown },
  ) {
    super(
      reason === "too_small"
        ? "The computer's files do not fit a smaller size"
        : "This computer size is not available",
      options,
    );
    this.name = "SandboxSizeUnavailableError";
  }
}

/** A file is over the size limit of the computer read or write it was part of. */
export class SandboxFileTooLargeError extends Error {
  readonly code = "SANDBOX_FILE_TOO_LARGE";
  constructor(
    readonly maxBytes: number,
    options?: { cause?: unknown },
  ) {
    super(`computer file exceeds ${maxBytes} bytes`, options);
    this.name = "SandboxFileTooLargeError";
  }
}
