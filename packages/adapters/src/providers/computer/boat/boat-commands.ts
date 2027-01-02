import { randomUUID } from "node:crypto";
import type { BoatApi, Command200Response, CommandResponse } from "@boatdev/sdk";
import {
  SandboxDamagedError,
  SandboxRateLimitError,
  SandboxUnavailableError,
} from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { ComputerPreparation } from "../../../computers/computer-preparation.js";
import { shellQuote } from "../../../computers/screens/computer-support.js";
import type { BoatSandboxSdk } from "./boat-client.js";
import { BOAT_GONE_CHECK_TIMEOUT_MS, nextPoll } from "./boat-client.js";
import type { BoatCommandResult } from "./boat-command-result.js";
import { commandFailure, diskFailure, systemDamaged } from "./boat-command-result.js";
import {
  BoatApiError,
  boatCwdMissing,
  boatFilesystemDisconnected,
  boatReadOnlyFilesystem,
  boatSdk,
} from "./boat-errors.js";
import { archiveSpace, USE_MEMORY } from "./boat-export-parts.js";
import { removeLeftoversCommand } from "./boat-leftovers.js";
import type { BoatLifecycle, BoatTarget } from "./boat-lifecycle.js";
import { notRunning, pollDelay } from "./boat-lifecycle.js";

/** The output of a finished detached command keeps at most this much of each stream's end. */
const BOAT_COMMAND_TAIL_BYTES = 1_000_000;
/** Node's fetch drops a response with no headers after 300s; leave headroom above 240s sync backups. */
const BOAT_API_COMMAND_TIMEOUT_SECONDS = 250;

export class BoatCommands {
  constructor(
    private readonly client: BoatSandboxSdk,
    private readonly lifecycle: BoatLifecycle,
    private readonly preparations: ComputerPreparation,
  ) {}

  async removeDirectory(id: string, dir: string): Promise<void> {
    await bestEffort(
      "remove restore parts",
      this.rawCommand(id, `rm -rf -- ${shellQuote(dir)}`, 30),
    );
  }

  async removeArchive(id: string, archive: string): Promise<void> {
    // An export can move to shared memory when the disk is full.
    const files = [archive, archive.replace(/^\/tmp\//, "/dev/shm/")].map(shellQuote);
    await bestEffort(
      "remove workspace archive and batch lists",
      this.rawCommand(id, `rm -f -- ${files.map((file) => `${file} ${file}.*`).join(" ")}`, 10),
    );
  }

  /** Not detached: Boat cannot start a detached command when the disk has no room for its logs. */
  async removeLeftoverArchives(id: string, archive: string): Promise<boolean> {
    const command = `${removeLeftoversCommand(archive)}\n${archiveSpace(false).join("\n")}`;
    const result = await bestEffort(
      "remove leftover workspace archives",
      this.rawCommand(id, command, 30),
    );
    return result?.exitCode === USE_MEMORY;
  }

  async removeFile(id: string, file: string): Promise<void> {
    await this.rawCommand(id, `rm -f -- ${shellQuote(file)}`, 10).catch(() => undefined);
  }

  async runDevCommand(
    target: BoatTarget,
    argv: string,
    cwd: string | undefined,
    timeoutMs: number,
    signal: AbortSignal,
  ) {
    const ttl = target.devTtlSeconds;
    await this.lifecycle.wake(target, signal);
    signal.throwIfAborted();
    const until = Date.now() + timeoutMs;
    // Keep the short idle window even for a command that may finish early.
    const interval = ttl && (ttl * 1000) / 2;
    const timer =
      ttl && interval && timeoutMs > interval
        ? setInterval(() => {
            if (!signal.aborted && Date.now() < until)
              void bestEffort(
                "renew active dev sandbox",
                this.lifecycle.renewDevCommand(target.id, ttl),
              );
          }, interval)
        : undefined;
    timer?.unref();
    return this.runCommand(target, argv, cwd, timeoutMs, signal).finally(() =>
      clearInterval(timer),
    );
  }

  async runCommand(
    sandbox: BoatTarget,
    command: string,
    cwd: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
    background = false,
  ): Promise<BoatCommandResult> {
    const { id } = sandbox;
    const marker = `/tmp/rakazo-command-${randomUUID()}.completed-124`;
    const wrapped = timeoutCommand(command, timeoutMs, marker);
    const timeoutSeconds = Math.ceil(timeoutMs / 1_000);
    const detached = background || timeoutSeconds + 5 > BOAT_API_COMMAND_TIMEOUT_SECONDS;
    let runningDetached = false;
    try {
      const response = await this.lifecycle.whenRunnable(sandbox, signal, () =>
        this.client.command(
          {
            sandboxId: id,
            commandRequest: {
              command: wrapped,
              cwd,
              ...(detached
                ? { detached: true }
                : {
                    timeoutSeconds: Math.min(timeoutSeconds + 5, BOAT_API_COMMAND_TIMEOUT_SECONDS),
                  }),
            },
          },
          signal ? { signal } : undefined,
        ),
      );
      runningDetached = !isFinishedCommand(response);
      const result = isFinishedCommand(response)
        ? commandResponse(response)
        : await this.waitForCommand(id, response.processId, timeoutMs + 10_000, signal);
      runningDetached = false;
      if (result.exitCode !== 0 && systemDamaged(result.stderr)) {
        await this.markDamaged(id, new Error(commandFailure(result)));
      }
      if (result.exitCode !== 124 || result.timedOut) return result;
      const completed = await this.rawCommand(id, `test -f ${shellQuote(marker)}`, 10);
      if (completed.exitCode === 0) {
        await this.removeFile(id, marker);
        return result;
      }
      return { ...result, timedOut: true };
    } catch (error) {
      if (
        boatReadOnlyFilesystem(error) ||
        boatFilesystemDisconnected(error) ||
        (cwd === undefined && boatCwdMissing(error))
      ) {
        // Without a requested cwd, Boat runs in the machine's home directory; a missing home
        // or a read-only/disconnected mount means the sandbox cannot run commands.
        await this.markDamaged(id, error);
      }
      // A detached command outlives a follow that failed, so it is stopped too.
      if (runningDetached || signal?.aborted || isAbortError(error)) {
        await this.terminateCommand(id, marker).catch(() => undefined);
      }
      throw error;
    }
  }

  /** Clears preparation state, logs Boat's view of the sandbox, and throws `SandboxDamagedError`. */
  async markDamaged(id: string, cause: unknown): Promise<never> {
    // The next start checks it again rather than trust an earlier preparation.
    if (this.preparations.isReady(id)) this.preparations.forget(id);
    await this.logDamaged(id);
    throw new SandboxDamagedError({ cause });
  }

  /** Fails a setup command, treating disk or read-only filesystem errors as a damaged sandbox. */
  async failSetupCommand(id: string, stderr: string, failure: Error): Promise<never> {
    if (diskFailure(stderr) === "disk_error") await this.markDamaged(id, failure);
    throw failure;
  }

  /** Writes a file only `user` can read, into the command environment directory. */
  async writePrivateFile(
    sandbox: BoatTarget,
    file: string,
    content: string,
    envDirCommand: string,
    signal: AbortSignal,
  ): Promise<void> {
    // Preparation makes the private directory; repeat it for commands that skipped preparation.
    if (!this.preparations.isReady(sandbox.id)) {
      const result = await this.runCommand(sandbox, envDirCommand, undefined, 60_000, signal);
      if (result.exitCode !== 0) {
        await this.failSetupCommand(
          sandbox.id,
          result.stderr,
          new Error(`could not prepare Boat command environment (${commandFailure(result)})`),
        );
      }
    }
    try {
      await this.lifecycle.whenRunnable(sandbox, signal, () =>
        this.client.writeFile(
          {
            sandboxId: sandbox.id,
            fileWriteRequest: {
              path: file,
              content: Buffer.from(content).toString("base64"),
              encoding: "base64",
            },
          },
          { signal },
        ),
      );
    } catch (error) {
      if (boatReadOnlyFilesystem(error) || boatFilesystemDisconnected(error)) {
        await this.markDamaged(sandbox.id, error);
      }
      throw error;
    }
  }

  /**
   * What Boat says about a machine that cannot start programs. A restore that never finished
   * (`hydrated` false long after a start) or saves that keep failing point at Boat's storage.
   */
  private async logDamaged(id: string): Promise<void> {
    const sandbox = await this.client
      .get({ sandboxId: id }, { signal: AbortSignal.timeout(BOAT_GONE_CHECK_TIMEOUT_MS) })
      .then(({ sandbox }) => sandbox)
      .catch(() => undefined);
    getLogger().warn("sandbox.damaged", {
      provider: "boat",
      ...(sandbox
        ? {
            state: sandbox.state,
            hydrated: sandbox.hydrated,
            lastSnapshotStatus: sandbox.lastSnapshotStatus ?? undefined,
            stopStatus: sandbox.stop?.status,
            health: sandbox.health,
          }
        : {}),
    });
  }

  /** Waits for a detached command on its output stream, or by polling when that is unavailable. */
  private async waitForCommand(
    id: string,
    processId: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<BoatCommandResult> {
    const deadline = Date.now() + timeoutMs;
    return (
      (await this.followCommand(id, processId, deadline, signal)) ??
      this.pollCommand(id, processId, deadline, signal)
    );
  }

  /**
   * The command's result from Boat's output stream, which costs one request per ten minutes.
   * Undefined at the deadline, or when Boat refused or ended the stream without the command's
   * exit; status polls then stop the command or read how it ended.
   */
  private async followCommand(
    id: string,
    processId: number,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<BoatCommandResult | undefined> {
    const { FetchError, followCommand } = await boatSdk();
    const attachSignal = deadlineSignal(Math.max(deadline - Date.now(), 0), signal);
    let stdoutTruncated = false;
    const output = { stdout: "", stderr: "" };
    try {
      for await (const frame of followCommand(
        // The helper only attaches; this client's attach waits out Boat's rate limit.
        this.client as Pick<BoatApi, "attachCommandRaw"> as BoatApi,
        id,
        processId,
        { signal: attachSignal },
      )) {
        if (frame.type === "stdout" || frame.type === "stderr") {
          const text = `${output[frame.type]}${frame.data ?? ""}`;
          output[frame.type] = utf8Tail(text);
          if (frame.type === "stdout" && output.stdout.length < text.length) stdoutTruncated = true;
        } else if (frame.type === "exit") {
          return { ...output, stdoutTruncated, exitCode: frame.exitCode ?? 1, timedOut: false };
        } else if (frame.type === "error") {
          return undefined;
        }
      }
    } catch (error) {
      // A rate limit, or the SDK's own idle timer ending the attach (on its request, or while it
      // waits at the request gate), leaves the command to status polls too.
      const unavailable =
        attachSignal.aborted ||
        error instanceof BoatApiError ||
        error instanceof SandboxRateLimitError ||
        isAbortError(error instanceof FetchError ? error.cause : error);
      if (signal?.aborted || !unavailable) throw error;
    }
    return undefined;
  }

  private async pollCommand(
    id: string,
    processId: number,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<BoatCommandResult> {
    for (let pause = 500; ; pause = nextPoll(pause)) {
      if (signal?.aborted) throw signal.reason ?? new Error("command aborted");
      const status = await this.client
        .commandStatus(
          { sandboxId: id, processId, tailBytes: BOAT_COMMAND_TAIL_BYTES },
          signal ? { signal } : undefined,
        )
        .catch((error: unknown) => {
          // The machine stopped under the command, which ended with it; running it again could
          // repeat what it already did, so the caller retries later instead.
          throw notRunning(error) ? new SandboxUnavailableError({ cause: error }) : error;
        });
      if (!status.running) {
        return {
          stdout: status.stdout,
          stdoutTruncated: status.stdoutTruncated,
          stderr: status.stderr,
          exitCode: status.exitCode ?? 1,
          timedOut: false,
        };
      }
      if (Date.now() >= deadline) {
        const pid = status.pid ?? processId;
        await this.rawCommand(
          id,
          `kill -TERM -- -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null || true`,
          10,
        ).catch(() => undefined);
        return { stdout: status.stdout, stderr: status.stderr, exitCode: 124, timedOut: true };
      }
      await pollDelay(pause, signal);
    }
  }

  private async terminateCommand(id: string, marker: string): Promise<void> {
    const pattern = marker.replace("rakazo", "[r]akazo");
    await this.rawCommand(
      id,
      `pkill -TERM -f ${shellQuote(pattern)} 2>/dev/null || true; sleep 0.2; pkill -KILL -f ${shellQuote(pattern)} 2>/dev/null || true`,
      10,
    );
  }

  private async rawCommand(id: string, command: string, timeoutSeconds: number) {
    // Bounds the wait for a rate-limited Boat too, so cancellation cleanup cannot hang on it.
    const response = await this.client.command(
      { sandboxId: id, commandRequest: { command, timeoutSeconds } },
      { signal: AbortSignal.timeout(timeoutSeconds * 1_000 + 5_000) },
    );
    if (!isFinishedCommand(response)) {
      return this.waitForCommand(id, response.processId, timeoutSeconds * 1_000 + 5_000);
    }
    return commandResponse(response);
  }
}

/** The end of `text` within the byte budget a status poll reads, never splitting a character. */
function utf8Tail(text: string): string {
  if (text.length * 3 <= BOAT_COMMAND_TAIL_BYTES) return text;
  const bytes = Buffer.from(text);
  if (bytes.length <= BOAT_COMMAND_TAIL_BYTES) return text;
  let start = bytes.length - BOAT_COMMAND_TAIL_BYTES;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start).toString();
}

function timeoutCommand(command: string, timeoutMs: number, marker: string): string {
  const seconds = Math.max(timeoutMs / 1_000, 0.001);
  const completionScript =
    '"$@"; status=$?; if [ "$status" -eq 124 ]; then : > "$0"; fi; exit "$status"';
  return [
    "timeout",
    "--kill-after=1s",
    `${seconds}s`,
    "sh",
    "-c",
    completionScript,
    marker,
    "bash",
    "-lc",
    command,
  ]
    .map(shellQuote)
    .join(" ");
}

function isFinishedCommand(response: Command200Response): response is CommandResponse {
  return response.type === "command.finished";
}

function commandResponse(response: CommandResponse): BoatCommandResult {
  return {
    stdout: response.stdout,
    stdoutTruncated: response.stdoutTruncated,
    stderr: response.stderr,
    exitCode: response.exitCode ?? 1,
    timedOut: response.timedOut,
  };
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /aborted/i.test(error.message));
}
