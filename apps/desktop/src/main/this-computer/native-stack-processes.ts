import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import type { WriteStream } from "node:fs";
import { createWriteStream } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ForkNode, NodeProcess, NodeScript } from "@rakazo/core/node/node-process";
import { STOP_WITH_COMPUTERS_SIGNAL } from "@rakazo/core/node/shutdown-signals";
import { bestEffort } from "@rakazo/logging";

export const STOP_GRACE_MS = 10_000;
/** Longer than the worker's own limits: a minute for its jobs, then three for its computers. */
const WORKER_SHUTDOWN_GRACE_MS = 5 * 60_000;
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

/** Starts a service's process: an executable, or a Node script. */
export type Launch = (spec: ServiceSpec) => ChildProcess | NodeProcess;

/** Runs a Node script to completion: its exit code, 124 after the timeout, 130 after an abort. */
export function runNode(
  fork: ForkNode,
  script: NodeScript,
  options: { timeoutMs: number; signal: AbortSignal; onLine: (line: string) => void },
): Promise<number> {
  if (options.signal.aborted) return Promise.resolve(130);
  return new Promise((resolve) => {
    const child = fork(script);
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener("abort", abort);
      resolve(code);
    };
    const terminate = (code: number) => {
      child.kill("SIGKILL");
      finish(code);
    };
    const abort = () => terminate(130);
    const timer = setTimeout(() => terminate(124), options.timeoutMs);
    options.signal.addEventListener("abort", abort, { once: true });
    for (const stream of [child.stdout, child.stderr]) {
      let pending = "";
      stream.setEncoding("utf8");
      stream.on("data", (text: string) => {
        const parts = (pending + text).split(/\r?\n/);
        pending = parts.pop() ?? "";
        for (const line of parts) if (line !== "") options.onLine(line);
      });
      stream.on("end", () => pending && options.onLine(pending));
    }
    child.once("error", (error: Error) => {
      options.onLine(error.message);
      finish(1);
    });
    child.once("close", (code: number | null) => finish(code ?? 1));
  });
}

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
  private child: ChildProcess | NodeProcess | null = null;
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
      launch: Launch;
      logDir: string;
      runDir: string;
      /** Called when the process exits unexpectedly; returns whether to restart it. */
      onCrash: (service: Service) => boolean;
    },
  ) {}

  get alive(): boolean {
    return this.child !== null;
  }

  start() {
    this.stopping = false;
    const startedAt = Date.now();
    this.log ??= createWriteStream(path.join(this.ctx.logDir, `${this.spec.name}.log`), {
      flags: "a",
      mode: 0o600,
    });
    const child = this.ctx.launch(this.spec);
    this.child = child;
    // A utility process has its PID only once it has started.
    const recordPid = () => {
      if (child.pid)
        void bestEffort(
          "write native stack PID",
          writeFile(this.pidFile(), `${child.pid}\n`, { mode: 0o600 }),
        );
    };
    if (child.pid) recordPid();
    else child.once("spawn", recordPid);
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
  private settle(child: ChildProcess | NodeProcess, startedAt: number) {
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
    if (signal.aborted) return Promise.reject(new Error("aborted"));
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

  async stop(graceMs = STOP_GRACE_MS, stopSignal = this.spec.stopSignal) {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    const child = this.child;
    // A child without a PID may still be starting (a utility process) or have failed to spawn;
    // either way it reports its end, so it is stopped and awaited like a running one.
    if (child && (child.exitCode !== null || child.signalCode !== null)) this.settle(child, 0);
    else if (child) {
      const exited = new Promise<void>((resolve) => this.exitListeners.add(resolve));
      child.kill(stopSignal);
      const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
      await exited;
      clearTimeout(timer);
    }
    try {
      await rm(this.pidFile(), { force: true });
    } finally {
      const log = this.log;
      this.log = null;
      await new Promise<void>((resolve) => (log ? log.end(resolve) : resolve()));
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
 * Stops the services, Postgres last, and reports the first failure after all settle. The worker
 * saves and stops the bot computers first when asked to.
 */
export async function stopAllServices(
  services: Service[],
  withComputers: boolean,
): Promise<{
  live: Service[];
  failure: PromiseRejectedResult | undefined;
}> {
  const stop = async (names: string[], ...how: Parameters<Service["stop"]>) => {
    const group = services.filter(({ spec }) => names.includes(spec.name));
    const results = await Promise.allSettled(group.map((service) => service.stop(...how)));
    return results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  };
  const failures = [await stop(withComputers ? ["api", "web"] : ["api", "worker", "web"])];
  // The API runs chat turns too, and one still going could start a stopped computer again.
  if (withComputers)
    failures.push(
      failures[0] === undefined
        ? await stop(["worker"], WORKER_SHUTDOWN_GRACE_MS, STOP_WITH_COMPUTERS_SIGNAL)
        : await stop(["worker"]),
    );
  failures.push(await stop(["postgres"], 30_000));
  return {
    live: services.filter((service) => service.alive),
    failure: failures.find((failure) => failure !== undefined),
  };
}
