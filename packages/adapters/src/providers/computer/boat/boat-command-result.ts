import type { ProcessEvent } from "@rakazo/adapter-kit";
import { SandboxDamagedError, WorkspaceSaveFailedError } from "@rakazo/adapter-kit";

export interface BoatCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  stdoutTruncated?: boolean;
}

export function* commandEvents(result: BoatCommandResult): Iterable<ProcessEvent> {
  if (result.stdout) yield { type: "stdout", data: result.stdout };
  if (result.stderr) yield { type: "stderr", data: result.stderr };
  yield {
    type: "exit",
    code: result.exitCode,
    ...(result.stdoutTruncated && { stdoutTruncated: true }),
  };
}

/** Exit status of a listing that met an entry it could not read. */
export const BOAT_LISTING_UNREADABLE = 3;

/** Why a setup command failed, without its full output: a timeout, or the exit code and last line. */
export function commandFailure(result: BoatCommandResult): string {
  if (result.timedOut) return "timed out";
  const last = (result.stderr || result.stdout).trim().split("\n").at(-1)?.slice(0, 300);
  return last ? `exit ${result.exitCode}: ${last}` : `exit ${result.exitCode}`;
}

/**
 * Boat's runner starts each command with `systemd-run` and sources the machine's environment
 * before our command line runs. These failures come from that, so the machine's system files are
 * missing or broken; the command itself never started. A machine whose user is missing from
 * `/etc/passwd` has lost its system files the same way.
 */
const BOAT_SYSTEM_DAMAGED =
  /^(?:Executable not found in \$PATH: "systemd-run"|ENOENT: no such file or directory, posix_spawn 'systemd-run'|environment: line \d+: \/usr\/bin\/[\w.-]+: cannot execute: required file not found|sudo: you do not exist in the passwd database)$/m;

export function systemDamaged(stderr: string): boolean {
  return BOAT_SYSTEM_DAMAGED.test(stderr);
}

/** The disk failure a command's error output reports, read from each line's reason, not its paths. */
export function diskFailure(output: string): "disk_full" | "disk_error" | undefined {
  const reasons = output.split("\n").map((line) => line.slice(line.lastIndexOf(": ") + 2).trim());
  if (reasons.includes("No space left on device")) return "disk_full";
  if (
    reasons.some((reason) =>
      [
        "Input/output error",
        "Transport endpoint is not connected",
        "Read-only file system",
      ].includes(reason),
    )
  )
    return "disk_error";
  return undefined;
}

/** How a listing command ended. Its output is file names, never an error message. */
export function commandStatus(result: BoatCommandResult): string {
  if (result.timedOut) return "timed out";
  if (result.stdoutTruncated) return "incomplete output";
  if (result.exitCode === BOAT_LISTING_UNREADABLE) return "an entry could not be read";
  const reasons = errorReasons(result.stderr);
  return reasons ? `exit ${result.exitCode}: ${reasons}` : `exit ${result.exitCode}`;
}

/**
 * The system errors find and tar ended with, such as `No space left on device`, without the
 * workspace paths they name.
 */
function errorReasons(stderr: string): string {
  const reasons = new Set<string>();
  for (const line of stderr.split("\n")) {
    const reason = line.slice(line.lastIndexOf(": ") + 2).trim();
    if (line.includes(": ") && /^[A-Za-z][A-Za-z /]{0,79}$/.test(reason)) reasons.add(reason);
  }
  return [...reasons].slice(0, 3).join("; ");
}

/** Why a command of an export failed, as the reason a save reports when there is one. */
export function exportFailure(result: BoatCommandResult) {
  const failure = new Error(`could not archive Boat workspace (${commandStatus(result)})`);
  const reason = result.timedOut
    ? "timed_out"
    : result.exitCode === BOAT_LISTING_UNREADABLE || result.stdoutTruncated
      ? "unreadable"
      : diskFailure(result.stderr);
  return reason ? new WorkspaceSaveFailedError(reason, { cause: failure }) : failure;
}

/** Why a Boat home setup command failed; a dead home mount marks the sandbox damaged. */
export function prepareFailure(label: string, result: BoatCommandResult): Error {
  const failure = new Error(`${label} (${commandFailure(result)})`);
  return diskFailure(result.stderr) === "disk_error"
    ? new SandboxDamagedError({ cause: failure })
    : failure;
}
