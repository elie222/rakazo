import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import type { WriteStream } from "node:fs";
import { createWriteStream } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { bestEffort } from "@rakazo/logging";

const STOP_GRACE_MS = 10_000;
const STABLE_RUN_MS = 60_000;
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
      /** Called when the process exits unexpectedly; returns whether to restart it. */
      onCrash: (service: Service) => boolean;
    },
  ) {}

  get alive(): boolean {
    return this.child !== null;
  }

  /** True once `stop()` has ended this process (and cleared its restart timer), even if file cleanup threw. */
  get stopped(): boolean {
    return !this.alive && this.stopping;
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
        "write native stack PID",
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

  async stop(graceMs = STOP_GRACE_MS) {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    const child = this.child;
    if (child && (child.pid === undefined || child.exitCode !== null || child.signalCode !== null))
      this.settle(child, 0);
    else if (child) {
      const exited = new Promise<void>((resolve) => this.exitListeners.add(resolve));
      child.kill(this.spec.stopSignal);
      const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
      await exited;
      clearTimeout(timer);
    }
    try {
      await rm(this.pidFile(), { force: true });
    } finally {
      await new Promise<void>((resolve) => (this.log ? this.log.end(resolve) : resolve()));
      this.log = null;
    }
  }

  private line(line: string) {
    this.tail.push(line);
    if (this.tail.length > LOG_TAIL_LINES) this.tail.shift();
    for (const listener of this.lineListeners) listener(line);
  }

  private pidFile() {
    return path.join(this.ctx.runDir, `${this.spec.name}.pid`);
  }
}

/**
 * Stops every service, the database last and with a longer grace. A service leaves `services`
 * only once its stop succeeded, so the next stop retries the ones whose cleanup failed. Once all
 * of them ended, the first failure is thrown.
 */
export async function stopAll(services: Service[]): Promise<void> {
  const database = services.filter((service) => service.spec.name === "postgres");
  const others = services.filter((service) => !database.includes(service));
  const stopService = async (service: Service, graceMs?: number) => {
    await service.stop(graceMs);
    const index = services.indexOf(service);
    if (index !== -1) services.splice(index, 1);
  };
  const otherResults = await Promise.allSettled(others.map((service) => stopService(service)));
  const dbResults = await Promise.allSettled(
    database.map((service) => stopService(service, 30_000)),
  );
  const failure = [...otherResults, ...dbResults].find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failure) throw failure.reason;
}
