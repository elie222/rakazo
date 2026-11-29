// The processes of a native stack: the supervised service every program of the stack runs as,
// how its starts and stops end, and the helpers that inspect and signal a process this app does
// not hold, so a crashed session's leftovers can be told apart and stopped.
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import type { WriteStream } from "node:fs";
import { createWriteStream } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { bestEffort } from "@rakazo/logging";
import { t } from "../i18n.js";
import type { RunDocker } from "./docker-cli.js";

/** A process that stayed up this long starts its next crash from the shortest delay again. */
const STABLE_RUN_MS = 60_000;
const STOP_GRACE_MS = 10_000;
const LOG_TAIL_LINES = 12;

/** Doubles from one second up to thirty, so a crash loop never spins. */
export function restartDelay(attempt: number): number {
  return Math.min(1_000 * 2 ** attempt, 30_000);
}

export type SpawnProcess = (
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string> },
) => ChildProcess;

export const spawnProcess: SpawnProcess = (command, args, options) =>
  spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], shell: false });

export interface ServiceSpec {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** The runtime CLI passes SIGINT to Postgres, which then shuts down fast and cleanly. */
  stopSignal: NodeJS.Signals;
}

/** How a stop ended: the stop signal alone was enough ("clean"), SIGKILL had to finish it
 * ("forced"), or the process stayed up past the grace and its death was never seen ("stayed"). */
export type StopOutcome = "clean" | "forced" | "stayed";

/** A start attempt that failed, with what to tell the person and what the output showed. */
export class StartFailure extends Error {
  constructor(
    readonly userMessage: string,
    readonly output: string[] = [],
  ) {
    super(userMessage);
  }
}

export const downloadFailed = () =>
  t("Downloading Rakazo failed. Check the internet connection, then retry.");
export const servicesFailed = () =>
  t("Rakazo services did not start. Check the output below, then retry.");
export const stopFailed = () => t("Could not stop the local stack. Try again.");

/** One supervised process: output to its log file, restarted with backoff while the stack is up. */
export class Service {
  private child: ChildProcess | null = null;
  private log: WriteStream | null = null;
  private stopping = false;
  private attempts = 0;
  private restartTimer: NodeJS.Timeout | undefined;
  private lineListeners = new Set<(line: string) => void>();
  private exitListeners = new Set<() => void>();
  readonly tail: string[] = [];

  constructor(
    readonly spec: ServiceSpec,
    private readonly ctx: {
      spawn: SpawnProcess;
      logDir: string;
      runDir: string;
      sleep: (ms: number) => Promise<void>;
      /** Called when the process exits unexpectedly; returns whether to restart it. */
      onCrash: (service: Service) => boolean;
    },
  ) {}

  get alive(): boolean {
    return this.child !== null;
  }

  /** The process the last `start` spawned, or undefined when it could not be spawned. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  start() {
    this.stopping = false;
    const startedAt = Date.now();
    this.log ??= createWriteStream(path.join(this.ctx.logDir, `${this.spec.name}.log`), {
      flags: "a",
      mode: 0o600,
    });
    const child = this.ctx.spawn(this.spec.command, this.spec.args, {
      cwd: this.spec.cwd,
      env: this.spec.env,
    });
    this.child = child;
    if (child.pid)
      void bestEffort(
        "write the pid file",
        writeFile(this.pidFile(), `${child.pid}\n`, { mode: 0o600 }),
      );
    for (const stream of [child.stdout, child.stderr]) {
      let pending = "";
      stream?.setEncoding("utf8");
      stream?.on("data", (text: string) => {
        this.log?.write(text);
        const parts = (pending + text).split(/\r?\n/);
        pending = parts.pop() ?? "";
        for (const line of parts) this.line(line);
      });
    }
    child.once("error", (error) => this.line(error.message));
    // A process that fails to spawn emits `close` but never `exit`.
    child.once("exit", () => this.settle(child, startedAt));
    child.once("close", () => this.settle(child, startedAt));
  }

  /** Runs once per child, whichever of its exit events comes first. */
  private settle(child: ChildProcess, startedAt: number) {
    if (this.child !== child) return;
    this.child = null;
    for (const listener of this.exitListeners) listener();
    if (this.stopping || !this.ctx.onCrash(this)) return;
    if (Date.now() - startedAt >= STABLE_RUN_MS) this.attempts = 0;
    const delay = restartDelay(this.attempts++);
    this.line(`${this.spec.name} exited; restarting in ${delay / 1000}s`);
    this.restartTimer = setTimeout(() => {
      if (!this.stopping) this.start();
    }, delay);
  }

  /** Resolves on the first line `matches` accepts; rejects if the process exits or time runs out. */
  waitForLine(
    matches: (line: string) => boolean,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = (error?: Error) => {
        clearTimeout(timer);
        this.lineListeners.delete(onLine);
        this.exitListeners.delete(onExit);
        signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onLine = (line: string) => {
        if (matches(line)) done();
      };
      const onExit = () => done(new Error(`${this.spec.name} exited while starting`));
      const onAbort = () => done(new Error("aborted"));
      const timer = setTimeout(() => done(new Error(`${this.spec.name} did not start`)), timeoutMs);
      this.lineListeners.add(onLine);
      this.exitListeners.add(onExit);
      signal.addEventListener("abort", onAbort, { once: true });
      if (!this.alive) onExit();
    });
  }

  private line(line: string) {
    this.tail.push(line);
    if (this.tail.length > LOG_TAIL_LINES) this.tail.shift();
    for (const listener of this.lineListeners) listener(line);
  }

  private pidFile() {
    return path.join(this.ctx.runDir, `${this.spec.name}.pid`);
  }

  /**
   * Stops the process. The pid file goes only once its exit was seen; when it stayed up past
   * the grace, the file stays, so a later stop still reaches the process it names. `signaled`
   * says whether this stop delivered its signal to a process that was up: only then does a
   * clean outcome say the process took the signal, and passed on whatever it hands its own
   * signal to.
   */
  async stop(graceMs = STOP_GRACE_MS): Promise<{ outcome: StopOutcome; signaled: boolean }> {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    const child = this.child;
    // No child left means its exit was already seen, so the process is gone.
    let outcome: StopOutcome = "clean";
    let signaled = false;
    if (
      child &&
      (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
    ) {
      this.settle(child, 0);
    } else if (child) {
      // Only a signal the system accepted was this stop's to hand on: a refused kill leaves
      // a later exit as the process's own, and nothing it was holding is claimed as stopped.
      signaled = child.kill(this.spec.stopSignal);
      let onExit: () => void;
      const exitSeen = new Promise<void>((resolve) => {
        onExit = () => resolve();
        this.exitListeners.add(onExit);
      });
      let forced = false;
      for (let waited = 250; ; waited += 250) {
        const left = await Promise.race([
          exitSeen.then(() => true),
          this.ctx.sleep(250).then(() => false),
        ]);
        if (left) {
          outcome = forced ? "forced" : "clean";
          break;
        }
        if (waited === graceMs) {
          forced = true;
          child.kill("SIGKILL");
        } else if (waited > graceMs * 2) {
          // Past the second grace the exit is nobody's to wait for any longer.
          this.exitListeners.delete(onExit!);
          outcome = "stayed";
          break;
        }
      }
    }
    if (outcome !== "stayed") await rm(this.pidFile(), { force: true });
    await new Promise<void>((resolve) => (this.log ? this.log.end(resolve) : resolve()));
    this.log = null;
    return { outcome, signaled };
  }
}

/** True when nothing answers for `pid` any more: ESRCH is gone, and anything else is not. */
export function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** The command `pid` runs, or null when it could not be asked before the timeout. */
export async function commandOf(options: {
  run: RunDocker;
  stackDir: string;
  env: Record<string, string>;
  pid: number;
  signal: AbortSignal;
}): Promise<string | null> {
  const command = await options.run(
    "/bin/ps",
    ["-ww", "-o", "command=", "-p", String(options.pid)],
    {
      cwd: options.stackDir,
      env: options.env,
      timeoutMs: 5_000,
      signal: options.signal,
    },
  );
  return command.code === 0 ? command.stdout : null;
}

/**
 * True when a command line names a path inside `stackDir`: the directory is matched with a path
 * separator behind it, so a sibling that merely shares its prefix, such as one named
 * `stack-other`, never passes for this stack's.
 */
export function namesStackPath(command: string, stackDir: string): boolean {
  return command.includes(`${stackDir}${path.sep}`);
}

/**
 * Signals a process this app does not hold, and waits for its death. The stop signal alone
 * settling it is "clean"; SIGKILL finishing what it started is "forced"; a signal that was
 * refused, or a process that outlived the grace, is "stayed", and nothing is claimed.
 */
export async function killAndWait(options: {
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  pid: number;
  stopSignal: NodeJS.Signals;
  signal: AbortSignal;
}): Promise<StopOutcome> {
  const { sleep, pid, stopSignal, signal } = options;
  if (processGone(pid)) return "clean";
  try {
    process.kill(pid, stopSignal);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "clean" : "stayed";
  }
  let forced = false;
  for (let waited = 0; waited < STOP_GRACE_MS * 2 && !signal.aborted; waited += 250) {
    if (processGone(pid)) return forced ? "forced" : "clean";
    if (waited === STOP_GRACE_MS && !forced) {
      forced = true;
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // A kill that was refused leaves the process exactly as it was.
      }
    }
    await sleep(250, signal);
  }
  return processGone(pid) ? (forced ? "forced" : "clean") : "stayed";
}
