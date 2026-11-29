// This computer without Docker: the API, worker and web run as the person's own processes on
// loopback, the database as the official Postgres image in a VM of its own, and bot computers as
// VMs through the `local-vm` sandbox provider, all through the same computer runtime.
// Drives the same state and events as the Docker controller, so the setup screen is unchanged.
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import type { WriteStream } from "node:fs";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import type {
  DesktopLocalStackPhase,
  DesktopLocalStackState,
  DesktopUpdateState,
} from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging";
import { t } from "../i18n.js";
import { readPrivateFile, writePrivateFile } from "../setup/setup-store.js";
import type { RunDocker } from "./docker-cli.js";
import {
  allocateLoopbackPort,
  defaultSleep,
  ensureStackEnv,
  ensureStackToken,
  initialStackState,
  parseStackEnv,
  portFreeOnLoopback,
  STACK_ENV_FILE,
  STACK_ENV_TEMPLATE,
  STACK_HEALTH_TIMEOUT_MS,
  STACK_OUTPUT_LINES,
  STACK_WEB_URL_FILE,
  StackLifecycle,
  startInterrupted,
} from "./local-stack.js";
import type {
  ContainerRuntime,
  Fetch,
  RuntimeDeps,
  ServerBundle,
  ServerManifest,
} from "./mac-runtime.js";
import {
  CONTAINER_RUNTIME_VERSION,
  DownloadError,
  fetchServerBundle,
  installServerBundle,
  isInside,
  pruneRuntimes,
  RuntimeTooOldError,
  resolveContainerRuntime,
} from "./mac-runtime.js";
import type { StackIdentity } from "./stack-identity.js";
import { runningStackImage, stackAnswersAt, stackImageAt } from "./stack-identity.js";

/** Phases between `up-start` and a stop or failure, while the stack runs or restarts. */
const ACTIVE_PHASES = new Set<DesktopLocalStackPhase>(["starting", "waiting-healthy", "ready"]);
export const NATIVE_PORTS_FILE = ".native-ports";
/** The attach process and VM identity, kept in `run` until the VM's stop is confirmed. */
export const DATABASE_RUNTIME_FILE = "postgres-runtime.json";
/** The database VM, its network and its volume; computers are `rakazo-<uuid>` with a bot label. */
export const DATABASE_CONTAINER = "rakazo-postgres";
/** The image and digest Compose runs, so both stacks run the same database. */
export const POSTGRES_IMAGE =
  "postgres:16@sha256:e17e86066e5ef83e0952a9347f5c792b7ece00972e2aa787a6986f471b3dd3d5";
const POSTGRES_PLATFORM = "linux/arm64";
/** The owner and database. Fixed, so the owner can never be the runtime login whatever the `.env` names. */
const NATIVE_OWNER = "rakazo";
const NATIVE_DATABASE = "rakazo";
/** Written once a Docker move has copied everything, so a cut-short move reruns. */
const DOCKER_IMPORTED = ".docker-imported";
const COMPUTER_IMAGE = "ghcr.io/elie222/rakazo/computer";
const POSTGRES_LISTENING = "listening on IPv4 address";
const POSTGRES_READY = "database system is ready to accept connections";
const HEALTH_POLL_INTERVAL_MS = 1_000;
const POSTGRES_READY_TIMEOUT_MS = 120_000;
/** The one loopback address the web server listens on, so the only one an alias is asked at. */
const WEB_HOST = "127.0.0.1";
/** The VM logs ready before its published port reliably carries connections, so the host asks too. */
const DATABASE_ANSWER_ATTEMPTS = 30;
const DATABASE_ANSWER_TIMEOUT_MS = 1_000;
/** Postgres's SSLRequest: a length of 8 and the code 80877103, answered with one byte, S or N. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);
const MIGRATE_TIMEOUT_MS = 10 * 60_000;
const CLI_TIMEOUT_MS = 60_000;
const IMAGE_PULL_TIMEOUT_MS = 60 * 60_000;
const STOP_GRACE_MS = 10_000;
/** A process that stayed up this long starts its next crash from the shortest delay again. */
const STABLE_RUN_MS = 60_000;
const LOG_TAIL_LINES = 12;

/** Resolves once Postgres itself answers on the loopback port; a forwarder that only accepts is not enough. */
export function postgresAnswers(port: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port, signal });
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(DATABASE_ANSWER_TIMEOUT_MS, () => fail(new Error("Postgres did not answer")));
    socket.once("connect", () => socket.write(SSL_REQUEST));
    socket.once("data", (reply) => {
      socket.destroy();
      if (reply[0] === 0x4e || reply[0] === 0x53) resolve();
      else reject(new Error("Postgres sent an unexpected reply"));
    });
    socket.once("error", fail);
    socket.once("close", () => reject(new Error("Postgres closed the connection")));
  });
}

/** Doubles from one second up to thirty, so a crash loop never spins. */
export function restartDelay(attempt: number): number {
  return Math.min(1_000 * 2 ** attempt, 30_000);
}

export type SpawnProcess = (
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string> },
) => ChildProcess;

const spawnProcess: SpawnProcess = (command, args, options) =>
  spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], shell: false });

interface ServiceSpec {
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
type StopOutcome = "clean" | "forced" | "stayed";

/** One supervised process: output to its log file, restarted with backoff while the stack is up. */
class Service {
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
      void writeFile(this.pidFile(), `${child.pid}\n`, { mode: 0o600 }).catch(() => {});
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

  private line(line: string) {
    this.tail.push(line);
    if (this.tail.length > LOG_TAIL_LINES) this.tail.shift();
    for (const listener of this.lineListeners) listener(line);
  }

  private pidFile() {
    return path.join(this.ctx.runDir, `${this.spec.name}.pid`);
  }
}

interface NativePorts {
  postgres?: number;
  api?: number;
  /** Which runtime holds the database's volume: our own copy, or one the person runs. */
  database?: "ours" | "theirs";
}

/**
 * The database attach process this stack started, and the VM behind it, recorded the way the
 * start ran it: the runtime CLI path verbatim, spaces included, and the pid. The record stays
 * in `run` until the VM's stop is confirmed, so a later stop, of this session or of one that
 * crashed since, can still stop the VM and tell its attach process apart from another
 * installation's.
 */
interface DatabaseRuntime {
  cli: string;
  container: string;
  pid: number | null;
}

export interface DockerImportTarget {
  /** The runtime CLI, which runs Postgres's own tools inside the database VM. */
  cli: string;
  container: string;
  env: Record<string, string>;
  user: string;
  database: string;
  dataDir: string;
  signal: AbortSignal;
  onLine: (line: string) => void;
}

export interface NativeStackDeps extends StackIdentity {
  resourceDir: string;
  localWebUrl: string;
  serverBundle: ServerBundle;
  /** Runs the server's JavaScript: Electron's own binary as Node, or Node itself. */
  nodeBinary: string;
  env: NodeJS.ProcessEnv;
  uid: number;
  hostComputer?: { url: string; token: string };
  run: RunDocker;
  fetch: Fetch;
  exists: (file: string) => boolean;
  onState?: (state: DesktopLocalStackState) => void;
  /** Called when a reuse probe confirms a running stack without a phase change, so dependent UI can refresh. */
  onReuseConfirmed?: () => void;
  /** Set once the person agreed to move a Docker stack; reruns into a new database until it completes. */
  importFromDocker?: (target: DockerImportTarget) => Promise<void>;
  spawn?: SpawnProcess;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  databaseAnswers?: (port: number, signal: AbortSignal) => Promise<void>;
  portFree?: (port: number) => Promise<boolean>;
  allocatePort?: () => Promise<number>;
  healthTimeoutMs?: number;
  installers?: Partial<{
    server: (
      deps: RuntimeDeps,
      bundle: ServerBundle,
    ) => Promise<{ dir: string; manifest: ServerManifest }>;
    containerRuntime: (
      deps: RuntimeDeps & {
        uid: number;
        exists: (file: string) => boolean;
        appRoot: string;
        logRoot: string;
        keepOurs?: boolean;
      },
    ) => Promise<ContainerRuntime>;
  }>;
}

/** Process environment the services may inherit; everything else comes from the stack's `.env`. */
const INHERITED_ENV = [
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
];
/** `.env` lines only Compose reads; the database owner login never reaches the API or worker. */
const COMPOSE_ONLY =
  /^(?:POSTGRES_\w+|DATABASE_MIGRATION_URL|SANDBOX_SUPERVISOR_TOKEN|RAKAZO_(?:COMPUTER_)?IMAGE(?:_TAG)?|BUSYBOX_IMAGE|RAKAZO_WEB_BIND)$/;
/** What Compose hands the web service from `.env`. */
const WEB_ENV = [
  "RAKAZO_HOST",
  "RAKAZO_ALLOWED_HOSTS",
  "RAKAZO_CSP_SCRIPT_SRC",
  "RAKAZO_CSP_CONNECT_SRC",
  "RAKAZO_THEME",
  "CRISP_WEBSITE_ID",
  "LOG_LEVEL",
  "LOG_FORMAT",
];

/**
 * A saved port is kept while it is free, so the web origin (and its sign-in) survives relaunches.
 * `taken` holds ports already chosen for this start that nothing has bound yet.
 */
export async function choosePort(
  saved: number | undefined,
  portFree: (port: number) => Promise<boolean>,
  allocate: () => Promise<number>,
  taken: number[] = [],
): Promise<number> {
  if (
    saved !== undefined &&
    saved >= 1024 &&
    saved <= 65535 &&
    !taken.includes(saved) &&
    (await portFree(saved))
  )
    return saved;
  let port = await allocate();
  while (taken.includes(port)) port = await allocate();
  return port;
}

class StartFailure extends Error {
  constructor(
    readonly userMessage: string,
    readonly output: string[] = [],
  ) {
    super(userMessage);
  }
}

const downloadFailed = () =>
  t("Downloading Rakazo failed. Check the internet connection, then retry.");
const servicesFailed = () =>
  t("Rakazo services did not start. Check the output below, then retry.");
const stopFailed = () => t("Could not stop the local stack. Try again.");

export class NativeStackController extends StackLifecycle {
  private background: AbortController | null = null;
  private services: Service[] = [];
  /** True once this session's start may have left processes running, or the stack was found
   * answering, at its own origin or at a loopback alias of it; only a successful stop clears it. */
  private managedStackMayRun = false;
  /** Bumped when a stop succeeds, where the running flag clears; a probe started before
   * that success cannot record reuse afterwards, and a failed stop keeps the stack a candidate. */
  private stopGeneration = 0;
  /** The app version a downloaded update installs, whose server bundle is fetched ahead. */
  private nextVersion: string | null = null;
  private prefetch: { done: Promise<void>; abort: AbortController } | null = null;
  private pruning: Promise<void> = Promise.resolve();
  /** The one stop attempt this quit may make: in flight, "done", or null before one starts. */
  private quitStop: Promise<void> | "done" | null = null;

  constructor(private readonly deps: NativeStackDeps) {
    super(deps.imageTag, deps.localWebUrl, deps.onState);
  }

  /** True while any server process of this app is running, so quitting must stop them first. */
  hasProcesses(): boolean {
    return this.services.some((service) => service.alive);
  }

  /**
   * The stop a quit waits on, or null when nothing is left to try. At most one stop attempt
   * is made per quit: a process that stays up past its stop keeps the stack running and
   * would otherwise have every quit event start another stop against it, looping forever.
   * The pid files and the database record a failed stop keeps stay on disk, so the next
   * launch's orphan check still reaches whatever remained. A repeated quit event while the
   * stop is still under way joins it instead of cutting it short, and a start after an
   * aborted quit clears the attempt so a later quit can stop again.
   */
  stopBeforeQuit(): Promise<void> | null {
    if (this.quitStop === "done") return null;
    if (this.quitStop !== null) return this.quitStop;
    if (!this.hasProcesses()) return null;
    const done = bestEffort("stop local stack before quitting", this.stop()).then(() => {
      if (this.quitStop === done) this.quitStop = "done";
    });
    this.quitStop = done;
    return done;
  }

  /** True while a stack this app manages may have processes running: ones whose start ran
   * this session, ones a crashed session of this app left behind that the stack answered for,
   * or the start while it is under way. From `up-start` until a stop or failure, the stack is
   * up or coming back: Postgres may start before the next phase change, and a crashed service
   * waits out its restart delay with no phase change at all. */
  managedStackRunning(): boolean {
    return this.hasProcesses() || this.managedStackMayRun || ACTIVE_PHASES.has(this.current.phase);
  }

  /** Only processes this app started count: an orphan from a crashed launch is replaced. */
  async matchesDesiredStack(): Promise<boolean> {
    // A successful stop during the question invalidates its answer.
    const stopGeneration = this.stopGeneration;
    const live = () =>
      !this.stopInFlight() &&
      this.current.phase === "ready" &&
      this.services.every((service) => service.alive);
    if (!live()) return false;
    // The question carries only a challenge: a listener that proves itself is the stack, and
    // is taken for its own when it names the desired image. The token goes out only where no
    // proof came back, and then only behind the web process this session started, which holds
    // the origin and is this computer's own evidence that the stack is the one answering.
    const proven = await stackImageAt(this.deps, this.currentWebUrl, this.currentWebUrl, WEB_HOST);
    if (proven !== null)
      return this.foundRunning(proven === this.deps.imageTag, stopGeneration) && live();
    // A stop that finished while the challenge was pending has taken the stack down, so the
    // stack's own evidence is asked for again before anything private goes to the address.
    if (stopGeneration !== this.stopGeneration || this.stopInFlight() || !live()) return false;
    const image = await runningStackImage(this.deps, this.currentWebUrl);
    // A stop that began during the probe will end the server it answered from.
    return this.foundRunning(image === this.deps.imageTag, stopGeneration) && live();
  }

  async servesAddress(url: string): Promise<boolean> {
    // A successful stop during the question invalidates its answer.
    const stopGeneration = this.stopGeneration;
    if (this.stopInFlight()) return false;
    const answered = await stackAnswersAt(this.deps, url, this.currentWebUrl, WEB_HOST, () =>
      this.ownWebProcessRunning(),
    );
    return this.foundRunning(answered, stopGeneration);
  }

  /**
   * Whether a question that has just been answered found the stack running. A stop that succeeded
   * while it was pending may have stopped the stack it saw, so the finding is then dropped.
   * Otherwise the stack is this app's to stop from now on; the first such finding is announced,
   * since the phase stays idle and no lifecycle event follows it.
   */
  private foundRunning(found: boolean, stopGeneration: number): boolean {
    if (!found || stopGeneration !== this.stopGeneration) return false;
    if (!this.managedStackMayRun) {
      this.managedStackMayRun = true;
      this.deps.onReuseConfirmed?.();
    }
    // A stop still in flight ends the stack that answered.
    return !this.stopInFlight();
  }

  /**
   * Fetches the server bundle a downloaded app update will run, once this stack is up, so the
   * first start after the update finds it unpacked. A failure leaves that start to download it.
   */
  prefetchServerBundle(version: string) {
    if (version === this.deps.serverBundle.version || version === this.nextVersion) return;
    this.nextVersion = version;
    if (this.current.phase === "ready") this.startPrefetch();
  }

  private startPrefetch() {
    const version = this.nextVersion;
    if (version === null || this.prefetch !== null) return;
    const abort = new AbortController();
    const deps: RuntimeDeps = {
      dir: this.dir("runtime"),
      run: this.deps.run,
      fetch: this.deps.fetch,
      env: this.baseEnv(),
      signal: abort.signal,
      onBytes: () => undefined,
      onLine: () => undefined,
    };
    const install = this.deps.installers?.server ?? installServerBundle;
    const work = this.pruning.then(async () => {
      const bundle = await fetchServerBundle(deps, this.deps.serverBundle, version);
      if (bundle !== null) await install(deps, bundle);
    });
    const done = bestEffort("download the next server bundle", work).then(() => {
      if (this.prefetch?.done !== done) return;
      this.prefetch = null;
      // A newer update, or a restart that cut this one short, fetches again while the stack runs.
      if (abort.signal.aborted || this.nextVersion !== version) {
        if (this.current.phase === "ready") this.startPrefetch();
      }
    });
    this.prefetch = { done, abort };
  }

  /**
   * Stops every process; the database, data and downloads stay for the next start. Ownership
   * clears only once every process this app started, every one a pid file still names, and the
   * database VM are confirmed down. A stop that cannot be confirmed keeps the stack this app's
   * to stop, and the menu's off-switch with it.
   */
  protected async shutdown() {
    const services = await this.stopServices();
    // Processes a crashed session left behind belong to no list of this session's, but the
    // stack is this app's to stop once it has answered, so its stop reaches them too.
    const orphans = await this.stopOrphans(new AbortController().signal);
    this.prefetch?.abort.abort();
    const databaseStopped = await this.confirmDatabaseStopped(services.database);
    if (services.confirmed && orphans.confirmed && databaseStopped) {
      this.stopGeneration += 1;
      this.managedStackMayRun = false;
      this.setState(initialStackState(this.deps.imageTag));
    } else {
      // Something this app started may still be running, so it stays this app's to stop.
      this.managedStackMayRun = true;
      this.setState({ ...this.current, phase: "failed", message: stopFailed() });
    }
  }

  protected async attemptFailed(error: unknown, signal: AbortSignal) {
    const services = await this.stopServices();
    // The database VM may still run when its stop could not be confirmed, so the stack stays
    // this app's to stop, and the menu keeps its off-switch for the stop that retries it.
    if (!(await this.confirmDatabaseStopped(services.database))) this.managedStackMayRun = true;
    if (signal.aborted) {
      this.push({ type: "failed", message: startInterrupted() });
    } else if (error instanceof StartFailure) {
      this.push({ type: "failed", message: error.userMessage, output: error.output });
    } else {
      this.push({
        type: "failed",
        message: servicesFailed(),
        output: [error instanceof Error ? error.message : String(error)],
      });
    }
  }

  private dir(...parts: string[]) {
    return path.join(this.deps.stackDir, ...parts);
  }

  protected async attempt(signal: AbortSignal) {
    // A start after an aborted quit owes the next quit its own stop attempt.
    this.quitStop = null;
    this.push({ type: "check-start" });
    await this.stopServices();
    for (const sub of ["runtime", "logs", "run", "data"]) {
      await mkdir(this.dir(sub), { recursive: true, mode: 0o700 });
    }
    this.push({ type: "prepare" });
    const template = await readFile(path.join(this.deps.resourceDir, STACK_ENV_TEMPLATE), "utf8");
    await ensureStackEnv(this.deps.stackDir, template, this.deps.randomHex);
    const stackToken = await ensureStackToken(this.deps.stackDir, this.deps.randomHex);
    const stackEnv = parseStackEnv(await readFile(this.dir(STACK_ENV_FILE), "utf8"));
    const orphans = await this.stopOrphans(signal);
    if (!orphans.confirmed) {
      // A process of the stack could not be stopped or told apart, so it may still run: the
      // stack stays this app's to stop, and the start waits for a try that can reach it.
      this.managedStackMayRun = true;
      throw new StartFailure(stopFailed());
    }
    await this.rotateLogs();

    this.push({ type: "pull-start" });
    // One failed install cancels the others, so a retry never races them over the same files.
    const installing = new AbortController();
    const runtimeDeps: RuntimeDeps = {
      dir: this.dir("runtime"),
      run: this.deps.run,
      fetch: this.deps.fetch,
      env: this.baseEnv(),
      signal: AbortSignal.any([signal, installing.signal]),
      onBytes: (name, bytes, total) => this.push({ type: "download", name, bytes, total }),
      onLine: (line) => this.push({ type: "output", line }),
    };
    const installers = this.deps.installers ?? {};
    const ports = await this.ports();
    let server: { dir: string; manifest: ServerManifest };
    let runtime: ContainerRuntime;
    const installs = [
      (installers.server ?? installServerBundle)(runtimeDeps, this.deps.serverBundle),
      (installers.containerRuntime ?? resolveContainerRuntime)({
        ...runtimeDeps,
        uid: this.deps.uid,
        exists: this.deps.exists,
        appRoot: this.dir("vm"),
        logRoot: this.dir("vm-logs"),
        keepOurs: ports.database === "ours",
      }).then(async (resolved) => {
        await this.pullDatabaseImage(resolved.cli, runtimeDeps.signal);
        return resolved;
      }),
    ] as const;
    try {
      [server, runtime] = await Promise.all(installs);
    } catch (error) {
      installing.abort();
      await Promise.allSettled(installs);
      if (signal.aborted) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      if (error instanceof DownloadError) throw new StartFailure(downloadFailed(), [detail]);
      if (error instanceof RuntimeTooOldError)
        throw new StartFailure(
          t("The computer runtime already running is too old. Update or quit it, then retry."),
          [detail],
        );
      throw new StartFailure(servicesFailed(), [detail]);
    }

    this.push({ type: "up-start" });
    const user = NATIVE_OWNER;
    const database = NATIVE_DATABASE;
    const password = stackEnv.get("POSTGRES_PASSWORD") ?? "";
    const appPassword = stackEnv.get("POSTGRES_APP_PASSWORD") ?? "";
    const imported = this.dir(DOCKER_IMPORTED);
    const moving = this.deps.importFromDocker !== undefined && !this.deps.exists(imported);
    if (moving) {
      // Without the marker, files copied by a move that was cut short are copied again.
      await rm(this.dir("data"), { recursive: true, force: true });
      await mkdir(this.dir("data"), { recursive: true, mode: 0o700 });
    }
    const portFree = this.deps.portFree ?? portFreeOnLoopback;
    const allocate = this.deps.allocatePort ?? allocateLoopbackPort;
    const databasePort = await this.ensureDatabase(
      runtime,
      ports,
      password,
      portFree,
      allocate,
      signal,
    );
    const postgres = this.service({
      name: "postgres",
      command: runtime.cli,
      args: ["start", "--attach", DATABASE_CONTAINER],
      cwd: this.deps.stackDir,
      env: this.baseEnv(),
      stopSignal: "SIGINT",
    });
    postgres.start();
    // On first start the image initializes the database on a socket-only server, which reports
    // ready too; the real server is the one that then listens on the network.
    let listening = false;
    // The line listener is up before anything else is awaited, so no early line is missed;
    // the record of the start is written while the lines come in.
    const ready = postgres.waitForLine(
      (line) => {
        listening ||= line.includes(POSTGRES_LISTENING);
        return listening && line.includes(POSTGRES_READY);
      },
      POSTGRES_READY_TIMEOUT_MS,
      signal,
    );
    // The record's write is still pending when Postgres exits early, so the rejection is
    // marked handled the moment the promise exists; the await below still reports it.
    void bestEffort("wait for the database to report ready", ready);
    // Recorded the way the start ran it, before anything can go wrong later: the exact CLI
    // path, spaces included, and the pid, so this VM stays stoppable and provable across a
    // crash until its stop is confirmed.
    await this.recordDatabaseRuntime(runtime.cli, postgres.pid ?? null);
    await ready.catch((error: Error) => {
      throw new StartFailure(servicesFailed(), [...postgres.tail, error.message]);
    });
    await this.waitForDatabasePort(databasePort, signal);

    const at = (login: string, secret: string) =>
      `postgres://${encodeURIComponent(login)}:${encodeURIComponent(secret)}@127.0.0.1:${databasePort}/${encodeURIComponent(database)}`;
    if (moving && this.deps.importFromDocker) {
      try {
        // A retry restores into an empty database again; the Docker stack is untouched.
        await this.psql(
          runtime.cli,
          "postgres",
          `DROP DATABASE IF EXISTS ${database} WITH (FORCE);\nCREATE DATABASE ${database};\n`,
          signal,
        );
        await this.deps.importFromDocker({
          cli: runtime.cli,
          container: DATABASE_CONTAINER,
          env: this.baseEnv(),
          user,
          database,
          dataDir: this.dir("data"),
          signal,
          onLine: (line) => this.push({ type: "output", line }),
        });
        await writeFile(imported, "", { mode: 0o600 });
      } catch (error) {
        if (signal.aborted) throw error;
        throw new StartFailure(
          t("Could not move your data from Docker. Check the output below, then retry."),
          [error instanceof Error ? error.message : String(error)],
        );
      }
    }

    const databaseUrl = at("rakazo_app", appPassword);
    const migrated = await this.deps.run(
      this.deps.nodeBinary,
      [path.join(server.dir, server.manifest.entrypoints.migrate)],
      {
        cwd: server.dir,
        env: {
          ...this.nodeEnv(),
          DATABASE_URL: databaseUrl,
          DATABASE_MIGRATION_URL: at(user, password),
          RAKAZO_DB_PACKAGE_DIR: path.join(server.dir, "packages", "db"),
        },
        timeoutMs: MIGRATE_TIMEOUT_MS,
        signal,
        onLine: (line) => this.push({ type: "output", line }),
      },
    );
    if (migrated.code !== 0) throw new StartFailure(servicesFailed());

    ports.api = await choosePort(ports.api, portFree, allocate, [databasePort]);
    await writePrivateFile(this.dir(NATIVE_PORTS_FILE), JSON.stringify(ports));
    const webPort = Number(new URL(this.currentWebUrl).port);
    const chosenWeb = await choosePort(webPort, portFree, allocate, [databasePort, ports.api]);
    if (chosenWeb !== webPort) this.currentWebUrl = `http://127.0.0.1:${chosenWeb}`;
    await writePrivateFile(this.dir(STACK_WEB_URL_FILE), this.currentWebUrl);

    const computerImage = `${stackEnv.get("RAKAZO_COMPUTER_IMAGE") || COMPUTER_IMAGE}:${this.deps.imageTag}`;
    const appEnv = this.appEnv(stackEnv, {
      DATABASE_URL: databaseUrl,
      LOCAL_VM_CLI: runtime.cli,
      LOCAL_VM_COMPUTER_IMAGE: computerImage,
      RAKAZO_DESKTOP_STACK_TOKEN: stackToken,
    });
    const entry = (name: keyof ServerManifest["entrypoints"]) =>
      path.join(server.dir, server.manifest.entrypoints[name]);
    const node = (name: string, args: string[], env: Record<string, string>) =>
      this.service({
        name,
        command: this.deps.nodeBinary,
        args,
        cwd: server.dir,
        env,
        stopSignal: "SIGTERM",
      });
    const api = node("api", [entry("api")], {
      ...appEnv,
      API_HOST: "127.0.0.1",
      API_PORT: String(ports.api),
      AUTH_PASSWORD_ENABLED: stackEnv.get("AUTH_PASSWORD_ENABLED") || "true",
      AUTH_BREACHED_PASSWORD_CHECK_ENABLED:
        stackEnv.get("AUTH_BREACHED_PASSWORD_CHECK_ENABLED") || "false",
    });
    // Busy runs allocate fast; a larger young generation cuts the worker's garbage collection.
    const worker = node("worker", ["--max-semi-space-size=64", entry("worker")], appEnv);
    const web = node("web", [entry("web")], {
      ...this.nodeEnv(),
      ...Object.fromEntries(
        WEB_ENV.flatMap((name) => {
          const value = stackEnv.get(name);
          return value ? [[name, value]] : [];
        }),
      ),
      API_PROXY_TARGET: `http://127.0.0.1:${ports.api}`,
      SCREEN_PROXY_SECRET: stackEnv.get("SCREEN_PROXY_SECRET") ?? "",
      WEB_HOST,
      WEB_PORT: String(chosenWeb),
      RAKAZO_DESKTOP_STACK_TOKEN: stackToken,
      RAKAZO_IMAGE_TAG: this.deps.imageTag,
    });
    for (const service of [api, worker, web]) service.start();

    this.push({ type: "wait-start" });
    const sleep = this.deps.sleep ?? defaultSleep;
    const deadline = Date.now() + (this.deps.healthTimeoutMs ?? STACK_HEALTH_TIMEOUT_MS);
    const crashed = () => this.services.find((service) => !service.alive);
    let apiHealthy = false;
    const runtimeRoot = await this.runtimeRoot(runtime.cli);
    while (!signal.aborted) {
      const down = crashed();
      if (down)
        throw new StartFailure(servicesFailed(), [...down.tail, `${down.spec.name} exited`]);
      apiHealthy ||= await this.deps
        .fetch(`http://127.0.0.1:${ports.api}/health`, { signal })
        .then((response) => response.ok)
        .catch(() => false);
      if (
        apiHealthy &&
        (await this.deps.probe(this.currentWebUrl, signal, stackToken)) === this.deps.imageTag
      ) {
        // A service that exits while the probe resolves is not restarted, so fail, not report ready.
        const down = crashed();
        if (down)
          throw new StartFailure(servicesFailed(), [...down.tail, `${down.spec.name} exited`]);
        this.push({ type: "ready" });
        // A prefetch in flight keeps its partial files; the next start prunes instead.
        if (this.prefetch === null) {
          this.pruning = pruneRuntimes(this.dir("runtime"), [
            `container-${CONTAINER_RUNTIME_VERSION}`,
            path.basename(path.dirname(server.dir)),
            ...(this.nextVersion === null ? [] : [`server-${this.nextVersion}`]),
            ...runtimeRoot,
          ]).catch(() => undefined);
          await this.pruning;
        }
        this.startPrefetch();
        this.pullComputerImage(runtime.cli, computerImage);
        return;
      }
      if (Date.now() >= deadline) break;
      await sleep(HEALTH_POLL_INTERVAL_MS, signal);
    }
    if (signal.aborted) throw new Error("aborted");
    throw new StartFailure(
      t("The stack started but the web app did not answer. Retry, and check the output below."),
      [...api.tail, ...web.tail].slice(-STACK_OUTPUT_LINES),
    );
  }

  /** Our own runtime copy may be an older pinned version still running; keep its directory. */
  private async runtimeRoot(cli: string): Promise<string[]> {
    const root = path.dirname(path.dirname(cli));
    return (await isInside(this.dir("runtime"), root)) ? [path.basename(root)] : [];
  }

  /**
   * Leaves the database VM created and stopped, publishing the saved port while it is free. A VM
   * left running by a launch that crashed is stopped first, since the runtime only attaches to a
   * VM it starts. A taken port recreates the VM on a new one; the volume, and so the data, stays.
   * Which runtime holds the database is recorded before anything is created in it, so a launch cut
   * short part-way still points later launches at that runtime.
   */
  private async ensureDatabase(
    runtime: ContainerRuntime,
    ports: NativePorts,
    password: string,
    portFree: (port: number) => Promise<boolean>,
    allocate: () => Promise<number>,
    signal: AbortSignal,
  ) {
    const cli = runtime.cli;
    const holder = runtime.ours ? "ours" : "theirs";
    let existing = await this.inspectDatabase(cli, signal);
    if (existing === null && ports.database !== undefined && ports.database !== holder) {
      throw new StartFailure(
        t("Your Rakazo data is in a different computer runtime. Quit the one running, then retry."),
      );
    }
    if (ports.database === undefined) {
      ports.database = holder;
      await writePrivateFile(this.dir(NATIVE_PORTS_FILE), JSON.stringify(ports));
    }
    if (existing?.running)
      await this.runtimeCommand(cli, ["stop", "--time", "30", DATABASE_CONTAINER], signal);
    const port = await choosePort(existing?.port ?? ports.postgres, portFree, allocate);
    ports.postgres = port;
    if (existing && existing.port !== port) {
      await this.runtimeCommand(cli, ["rm", DATABASE_CONTAINER], signal);
      existing = null;
    }
    if (existing === null) {
      for (const kind of ["network", "volume"]) {
        await this.runtimeCommand(cli, [kind, "create", DATABASE_CONTAINER], signal, {
          exists: true,
        });
      }
      await this.runtimeCommand(
        cli,
        [
          "create",
          "--name",
          DATABASE_CONTAINER,
          "--platform",
          POSTGRES_PLATFORM,
          "--network",
          DATABASE_CONTAINER,
          "--volume",
          `${DATABASE_CONTAINER}:/var/lib/postgresql/data`,
          // The volume's root holds lost+found, which initdb refuses.
          "--env",
          "PGDATA=/var/lib/postgresql/data/pgdata",
          "--env",
          `POSTGRES_USER=${NATIVE_OWNER}`,
          "--env",
          `POSTGRES_DB=${NATIVE_DATABASE}`,
          // Named only, so the value comes from the CLI's environment instead of its arguments.
          "--env",
          "POSTGRES_PASSWORD",
          "--publish",
          `127.0.0.1:${port}:5432`,
          "--memory",
          "1g",
          POSTGRES_IMAGE,
        ],
        signal,
        { env: { POSTGRES_PASSWORD: password } },
      );
    }
    await writePrivateFile(this.dir(NATIVE_PORTS_FILE), JSON.stringify(ports));
    return port;
  }

  private async inspectDatabase(
    cli: string,
    signal: AbortSignal,
  ): Promise<{ running: boolean; port: number | undefined } | null> {
    const result = await this.deps.run(cli, ["inspect", DATABASE_CONTAINER], {
      cwd: this.deps.stackDir,
      env: this.baseEnv(),
      timeoutMs: CLI_TIMEOUT_MS,
      signal,
    });
    if (result.code !== 0) {
      if (/not found/i.test(result.stderr)) return null;
      throw new Error(`container inspect exited with code ${result.code}: ${result.stderr.trim()}`);
    }
    const [record] = JSON.parse(result.stdout || "[]") as {
      configuration?: { publishedPorts?: { containerPort?: number; hostPort?: number }[] };
      status?: { state?: string };
    }[];
    if (!record) return null;
    return {
      running: record.status?.state === "running",
      port: record.configuration?.publishedPorts?.find((entry) => entry.containerPort === 5432)
        ?.hostPort,
    };
  }

  /** Fetches only the image's Apple silicon variant; one already present is not fetched again. */
  private async pullDatabaseImage(cli: string, signal: AbortSignal) {
    const options = { cwd: this.deps.stackDir, env: this.baseEnv(), signal };
    const present = await this.deps.run(cli, ["image", "inspect", POSTGRES_IMAGE], {
      ...options,
      timeoutMs: CLI_TIMEOUT_MS,
    });
    if (present.code === 0) return;
    const pulled = await this.deps.run(
      cli,
      ["image", "pull", "--platform", POSTGRES_PLATFORM, "--progress", "plain", POSTGRES_IMAGE],
      {
        ...options,
        timeoutMs: IMAGE_PULL_TIMEOUT_MS,
        onLine: (line) => this.push({ type: "output", line }),
      },
    );
    if (pulled.code !== 0 && !signal.aborted)
      throw new DownloadError(`Pulling the database image exited with code ${pulled.code}`);
  }

  private async waitForDatabasePort(port: number, signal: AbortSignal) {
    const answers = this.deps.databaseAnswers ?? postgresAnswers;
    const sleep = this.deps.sleep ?? defaultSleep;
    for (let attempt = 1; ; attempt++) {
      try {
        return await answers(port, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        if (attempt === DATABASE_ANSWER_ATTEMPTS)
          throw new StartFailure(servicesFailed(), [
            `Postgres did not answer on 127.0.0.1:${port}: ${error instanceof Error ? error.message : String(error)}`,
          ]);
        await sleep(HEALTH_POLL_INTERVAL_MS, signal);
      }
    }
  }

  private async runtimeCommand(
    cli: string,
    args: string[],
    signal: AbortSignal,
    options: { env?: Record<string, string>; exists?: boolean } = {},
  ) {
    const result = await this.deps.run(cli, args, {
      cwd: this.deps.stackDir,
      env: { ...this.baseEnv(), ...options.env },
      timeoutMs: CLI_TIMEOUT_MS,
      signal,
    });
    if (result.code === 0 || (options.exists && /already exists/i.test(result.stderr))) return;
    throw new StartFailure(servicesFailed(), [
      ...result.stderr.trim().split("\n").slice(-3),
      `container ${args.slice(0, 2).join(" ")} exited with code ${result.code}`,
    ]);
  }

  /** Runs SQL as the owner over the VM's own socket, so no password is needed or passed. */
  private async psql(cli: string, database: string, sql: string, signal: AbortSignal) {
    const result = await this.deps.run(
      cli,
      [
        "exec",
        "--interactive",
        DATABASE_CONTAINER,
        "psql",
        "-v",
        "ON_ERROR_STOP=1",
        "-q",
        "-U",
        NATIVE_OWNER,
        "-d",
        database,
      ],
      {
        cwd: this.deps.stackDir,
        env: this.baseEnv(),
        timeoutMs: CLI_TIMEOUT_MS,
        signal,
        input: sql,
      },
    );
    if (result.code !== 0)
      throw new Error(`psql exited with code ${result.code}: ${result.stderr.trim()}`);
  }

  private async ports(): Promise<NativePorts> {
    const raw = await readPrivateFile(this.dir(NATIVE_PORTS_FILE), 256);
    try {
      const parsed = JSON.parse(raw ?? "{}") as NativePorts;
      return {
        postgres: Number.isInteger(parsed.postgres) ? parsed.postgres : undefined,
        api: Number.isInteger(parsed.api) ? parsed.api : undefined,
        database:
          parsed.database === "ours" || parsed.database === "theirs" ? parsed.database : undefined,
      };
    } catch {
      return {};
    }
  }

  private service(spec: ServiceSpec): Service {
    const service = new Service(spec, {
      spawn: this.deps.spawn ?? spawnProcess,
      logDir: this.dir("logs"),
      runDir: this.dir("run"),
      sleep: (ms) => (this.deps.sleep ?? defaultSleep)(ms, new AbortController().signal),
      // Before the stack is ready a crash fails the start instead.
      onCrash: () => this.current.phase === "ready",
    });
    this.services.push(service);
    return service;
  }

  /** What stopping this session's services came to: whether each exited, and how the database's
   * attach process ended, so its VM is only ever called confirmed down on evidence. */
  private async stopServices(): Promise<{
    confirmed: boolean;
    database: {
      /** The attach process's exact runtime CLI, for a stack whose record is missing. */
      cli: string | null;
      outcome: StopOutcome | null;
      signaled: boolean;
    };
  }> {
    this.background?.abort();
    this.background = null;
    const services = this.services;
    const database = services.filter((service) => service.spec.name === "postgres");
    const others = await Promise.all(
      services
        .filter((service) => !database.includes(service))
        .map(async (service) => ({ service, stop: await service.stop() })),
    );
    const databases = await Promise.all(
      database.map(async (service) => ({ service, stop: await service.stop(30_000) })),
    );
    // A process that stayed up keeps its pid file and stays on the list, so the app still owns
    // it and the next stop reaches it again.
    this.services = [...others, ...databases]
      .filter((entry) => entry.stop.outcome === "stayed")
      .map((entry) => entry.service);
    const postgres = databases[0];
    return {
      confirmed: [...others, ...databases].every((entry) => entry.stop.outcome !== "stayed"),
      database: {
        cli: postgres?.service.spec.command ?? null,
        outcome: postgres?.stop.outcome ?? null,
        signaled: postgres?.stop.signaled ?? false,
      },
    };
  }

  /**
   * Confirms the database VM stopped, keeping the record of its identity until it did. A clean
   * outcome behind this stop's own signal is the attach process having taken the stop signal
   * and passed it on, which stops the VM with it. Every other ending, and a record with no
   * attach process of this session's left, is confirmed only by the VM's runtime, asked with
   * the exact CLI the start recorded, spaces included; until that answers, the record stays and
   * the stack stays this app's to stop.
   */
  private async confirmDatabaseStopped(database: {
    cli: string | null;
    outcome: StopOutcome | null;
    signaled: boolean;
  }): Promise<boolean> {
    if (database.outcome === "clean" && database.signaled) {
      await this.clearDatabaseRuntime();
      return true;
    }
    const record = await this.readDatabaseRuntime();
    const cli = record?.cli ?? (database.outcome === null ? null : database.cli);
    if (cli === null || cli === "") return true;
    const stopped = await this.stopDatabaseThroughRuntime(cli);
    if (stopped) await this.clearDatabaseRuntime();
    return stopped;
  }

  private databaseRuntimeFile() {
    return this.dir("run", DATABASE_RUNTIME_FILE);
  }

  /** The record of the database attach process and its VM, or null when there is none that reads. */
  private async readDatabaseRuntime(): Promise<DatabaseRuntime | null> {
    const raw = await readPrivateFile(this.databaseRuntimeFile(), 512);
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<DatabaseRuntime> | null;
      if (
        typeof parsed?.cli === "string" &&
        parsed.cli !== "" &&
        parsed.container === DATABASE_CONTAINER &&
        (parsed.pid === null || typeof parsed.pid === "number")
      )
        return { cli: parsed.cli, container: parsed.container, pid: parsed.pid };
    } catch {
      // Not a record: nothing is known.
    }
    return null;
  }

  private async recordDatabaseRuntime(cli: string, pid: number | null) {
    // `writePrivateFile` creates the record for this user alone.
    const record: DatabaseRuntime = { cli, container: DATABASE_CONTAINER, pid };
    await writePrivateFile(this.databaseRuntimeFile(), JSON.stringify(record));
  }

  private async clearDatabaseRuntime() {
    await rm(this.databaseRuntimeFile(), { force: true });
  }

  /**
   * A launch that crashed can leave its processes running; stop any whose command is ours. A
   * pid file goes only once the process behind it is confirmed gone, or confirmed to be no
   * longer one of this app's. A `ps` that would not answer, a kill that was refused, or a
   * database VM the runtime would not stop keeps the file and leaves the stack unconfirmed,
   * so the app keeps owning whatever may still run behind it.
   */
  private async stopOrphans(signal: AbortSignal): Promise<{ confirmed: boolean }> {
    const files = (await readdir(this.dir("run")).catch(() => [] as string[])).filter((file) =>
      file.endsWith(".pid"),
    );
    // As in a normal stop, the database goes last: a worker that loses it first stops slowly.
    files.sort((a, b) => Number(a === "postgres.pid") - Number(b === "postgres.pid"));
    let confirmed = true;
    for (const file of files) {
      const pidFile = this.dir("run", file);
      const pid = Number.parseInt((await readPrivateFile(pidFile, 32)) ?? "", 10);
      if (!Number.isInteger(pid) || pid <= 1 || this.processGone(pid)) {
        await rm(pidFile, { force: true });
        continue;
      }
      const command = await this.commandOf(pid, signal);
      if (command === null) {
        // The process cannot be told apart from one of ours, so it is not written off.
        confirmed = false;
        continue;
      }
      // An attach process of this stack's database is told apart by evidence of this
      // installation alone: the record of its start, or the runtime bundled inside this
      // stack's own directory. A command that merely carries the attach flag names another
      // installation's database just as well, and a CLI read out of a `ps` line is never run.
      const database = await this.databaseAttach(command, pid);
      if (database === null && !this.namesStackPath(command)) {
        // The pid now names a process of another program; the record is stale, not owned.
        await rm(pidFile, { force: true });
        continue;
      }
      const outcome = await this.killAndWait(
        pid,
        database !== null || file === "postgres.pid" ? "SIGINT" : "SIGTERM",
        signal,
      );
      if (outcome === "stayed") {
        confirmed = false;
        continue;
      }
      // SIGINT handed to the database's own CLI stops the VM with the process; SIGKILL cannot
      // pass anything on, so the VM is then stopped through the very runtime that ran it,
      // named by the exact record of the start. The identity goes on record before that stop
      // is attempted, so a stop that cannot confirm it leaves the CLI behind for the stop
      // that retries. Until the VM's stop is confirmed, the record stays.
      if (database !== null) {
        await this.recordDatabaseRuntime(database.cli, pid);
        if (outcome === "forced" && !(await this.stopDatabaseThroughRuntime(database.cli))) {
          confirmed = false;
          continue;
        }
        await this.clearDatabaseRuntime();
      }
      await rm(pidFile, { force: true });
    }
    return { confirmed };
  }

  /**
   * True when a command line names a path inside this stack's own directory: the directory is
   * matched with a path separator behind it, so a sibling that merely shares its prefix, such
   * as one named `stack-other`, never passes for this stack's.
   */
  private namesStackPath(command: string): boolean {
    return command.includes(`${this.deps.stackDir}${path.sep}`);
  }

  /**
   * Independent evidence that the command behind `pid` is this stack's own database attach
   * process, together with the exact CLI to stop its VM through: the command line and pid
   * this stack recorded when it started Postgres, or a command of the runtime bundled inside
   * this stack's own directory, which no other installation keeps. Null for anything else,
   * whatever the command carries.
   */
  private async databaseAttach(command: string, pid: number): Promise<{ cli: string } | null> {
    const suffix = ` start --attach ${DATABASE_CONTAINER}`;
    const line = command.trim();
    if (!line.endsWith(suffix)) return null;
    const cli = line.slice(0, line.length - suffix.length);
    if (cli === "") return null;
    const record = await this.readDatabaseRuntime();
    if (record !== null && record.pid === pid && record.cli === cli) return { cli };
    return (await isInside(this.dir("runtime"), cli)) ? { cli } : null;
  }

  /** True when nothing answers for `pid` any more: ESRCH is gone, and anything else is not. */
  private processGone(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }

  /** The command `pid` runs, or null when it could not be asked before the timeout. */
  private async commandOf(pid: number, signal: AbortSignal): Promise<string | null> {
    const command = await this.deps.run("/bin/ps", ["-ww", "-o", "command=", "-p", String(pid)], {
      cwd: this.deps.stackDir,
      env: this.baseEnv(),
      timeoutMs: 5_000,
      signal,
    });
    return command.code === 0 ? command.stdout : null;
  }

  /**
   * Stops the database VM through its runtime CLI: exit 0 stops it, and an answer saying it is
   * already gone is its being stopped. Anything else leaves the question open.
   */
  private async stopDatabaseThroughRuntime(cli: string): Promise<boolean> {
    const result = await this.deps.run(cli, ["stop", "--time", "30", DATABASE_CONTAINER], {
      cwd: this.deps.stackDir,
      env: this.baseEnv(),
      timeoutMs: CLI_TIMEOUT_MS,
      signal: new AbortController().signal,
    });
    return result.code === 0 || /not found|not running|already stopped/i.test(result.stderr);
  }

  /**
   * Signals a process this app does not hold, and waits for its death. The stop signal alone
   * settling it is "clean"; SIGKILL finishing what it started is "forced"; a signal that was
   * refused, or a process that outlived the grace, is "stayed", and nothing is claimed.
   */
  private async killAndWait(
    pid: number,
    stopSignal: NodeJS.Signals,
    signal: AbortSignal,
  ): Promise<StopOutcome> {
    const sleep = this.deps.sleep ?? defaultSleep;
    if (this.processGone(pid)) return "clean";
    try {
      process.kill(pid, stopSignal);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH" ? "clean" : "stayed";
    }
    let forced = false;
    for (let waited = 0; waited < STOP_GRACE_MS * 2 && !signal.aborted; waited += 250) {
      if (this.processGone(pid)) return forced ? "forced" : "clean";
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
    return this.processGone(pid) ? (forced ? "forced" : "clean") : "stayed";
  }

  /**
   * Independent local evidence that this app's own stack is running at its own origin, asked
   * nothing over the network: the web server's pid file, with the command behind the pid
   * naming this stack's directory. The web server binds the loopback address of the origin this
   * app saved by itself, so a server from before the challenge, which proves nothing there, is
   * then known to be the stack, and no fresh listener can take its place while the process runs.
   */
  private async ownWebProcessRunning(): Promise<boolean> {
    const pid = Number.parseInt((await readPrivateFile(this.dir("run", "web.pid"), 32)) ?? "", 10);
    if (!Number.isInteger(pid) || pid <= 1 || this.processGone(pid)) return false;
    const command = await this.commandOf(pid, new AbortController().signal);
    return command !== null && this.namesStackPath(command);
  }

  private async rotateLogs() {
    for (const name of ["postgres", "api", "worker", "web"]) {
      await rename(this.dir("logs", `${name}.log`), this.dir("logs", `${name}.previous.log`)).catch(
        () => undefined,
      );
    }
  }

  /** Background download so the first computer starts quickly; the stack does not wait for it. */
  private pullComputerImage(cli: string, image: string) {
    const controller = new AbortController();
    this.background = controller;
    void this.deps
      .run(cli, ["image", "pull", "--progress", "plain", image], {
        cwd: this.deps.stackDir,
        env: this.baseEnv(),
        timeoutMs: IMAGE_PULL_TIMEOUT_MS,
        signal: controller.signal,
      })
      .catch(() => undefined);
  }

  private baseEnv(): Record<string, string> {
    // A GUI launch may omit the directories where the user installs CLIs.
    const directories = [
      ...(this.deps.env.PATH ?? "").split(":"),
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
      path.posix.join(this.deps.env.HOME || homedir(), ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ];
    const env: Record<string, string> = {
      PATH: [...new Set(directories.filter(Boolean))].join(":"),
    };
    for (const name of INHERITED_ENV) {
      const value = this.deps.env[name];
      if (value) env[name] = value;
    }
    return env;
  }

  /** Electron's binary runs as Node, and the server reads no `.env` of its own. */
  private nodeEnv(): Record<string, string> {
    return {
      ...this.baseEnv(),
      ELECTRON_RUN_AS_NODE: "1",
      RAKAZO_ENV_FILE: "none",
      NODE_ENV: "production",
    };
  }

  /** The API and worker: the person's `.env` (as Compose passes it), then what this stack fixes. */
  private appEnv(
    stackEnv: Map<string, string>,
    fixed: Record<string, string>,
  ): Record<string, string> {
    const fromFile = Object.fromEntries(
      [...stackEnv].filter(([name, value]) => value !== "" && !COMPOSE_ONLY.test(name)),
    );
    const configuredPath = stackEnv.get("PATH");
    return {
      ...fromFile,
      ...this.nodeEnv(),
      ...(configuredPath === undefined ? {} : { PATH: configuredPath }),
      DATA_DIR: this.dir("data"),
      WAKEUP_DRIVER: "graphile",
      AGENT_RUNTIME: "pi",
      SANDBOX_PROVIDER: "local-vm",
      SANDBOX_HOST_URL: this.deps.hostComputer?.url ?? "",
      SANDBOX_HOST_TOKEN: this.deps.hostComputer?.token ?? "",
      // As on Docker: content stays on this computer, under its own disk encryption.
      CONTENT_ENCRYPTION: "off",
      // Only this computer can reach the stack, so its own model and tool servers are fair game.
      MCP_ALLOW_PRIVATE_ENDPOINT: "true",
      BETTER_AUTH_URL: this.currentWebUrl,
      WEB_ORIGIN: this.currentWebUrl,
      API_URL: this.currentWebUrl,
      ...fixed,
    };
  }
}

/** Once an app update is downloaded, a native stack fetches the server bundle it will run. */
export function prefetchForUpdate(stack: unknown, update: DesktopUpdateState) {
  if (update.phase !== "ready" || update.availableVersion === null) return;
  if (stack instanceof NativeStackController) stack.prefetchServerBundle(update.availableVersion);
}
