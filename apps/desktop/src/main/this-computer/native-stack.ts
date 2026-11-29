// This computer without Docker: the API, worker and web run as the person's own processes on
// loopback, the database as the official Postgres image in a VM of its own, and bot computers as
// VMs through the `local-vm` sandbox provider, all through the same computer runtime.
// Drives the same state and events as the Docker controller, so the setup screen is unchanged.
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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
import type { NativePorts } from "./native-stack-database.js";
import {
  choosePort,
  clearDatabaseRuntime,
  DATABASE_CONTAINER,
  DATABASE_RUNTIME_FILE,
  databaseAttach,
  ensureDatabase,
  NATIVE_DATABASE,
  NATIVE_OWNER,
  NATIVE_PORTS_FILE,
  postgresAnswers,
  psql,
  pullDatabaseImage,
  readDatabaseRuntime,
  recordDatabaseRuntime,
  stopDatabaseThroughRuntime,
  waitForDatabasePort,
} from "./native-stack-database.js";
import type { ServiceSpec, SpawnProcess, StopOutcome } from "./native-stack-processes.js";
import {
  commandOf,
  downloadFailed,
  killAndWait,
  namesStackPath,
  processGone,
  Service,
  StartFailure,
  servicesFailed,
  spawnProcess,
  stopFailed,
} from "./native-stack-processes.js";
import type { StackIdentity } from "./stack-identity.js";
import { runningStackImage, stackAnswersAt, stackImageAt } from "./stack-identity.js";

export { POSTGRES_IMAGE } from "./native-stack-database.js";
export type { SpawnProcess } from "./native-stack-processes.js";
export { restartDelay } from "./native-stack-processes.js";
export {
  choosePort,
  DATABASE_CONTAINER,
  DATABASE_RUNTIME_FILE,
  NATIVE_PORTS_FILE,
  postgresAnswers,
};

/** Phases between `up-start` and a stop or failure, while the stack runs or restarts. */
const ACTIVE_PHASES = new Set<DesktopLocalStackPhase>(["starting", "waiting-healthy", "ready"]);
/** Written once a Docker move has copied everything, so a cut-short move reruns. */
const DOCKER_IMPORTED = ".docker-imported";
const COMPUTER_IMAGE = "ghcr.io/elie222/rakazo/computer";
const POSTGRES_LISTENING = "listening on IPv4 address";
const POSTGRES_READY = "database system is ready to accept connections";
const HEALTH_POLL_INTERVAL_MS = 1_000;
const POSTGRES_READY_TIMEOUT_MS = 120_000;
/** The one loopback address the web server listens on, so the only one an alias is asked at. */
const WEB_HOST = "127.0.0.1";
const MIGRATE_TIMEOUT_MS = 10 * 60_000;
const IMAGE_PULL_TIMEOUT_MS = 60 * 60_000;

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
    if (!this.managedStackRunning()) return null;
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
    const services = await this.stopServices();
    for (const sub of ["runtime", "logs", "run", "data"]) {
      await mkdir(this.dir(sub), { recursive: true, mode: 0o700 });
    }
    this.push({ type: "prepare" });
    const template = await readFile(path.join(this.deps.resourceDir, STACK_ENV_TEMPLATE), "utf8");
    await ensureStackEnv(this.deps.stackDir, template, this.deps.randomHex);
    const stackToken = await ensureStackToken(this.deps.stackDir, this.deps.randomHex);
    const stackEnv = parseStackEnv(await readFile(this.dir(STACK_ENV_FILE), "utf8"));
    const orphans = await this.stopOrphans(signal);
    const databaseStopped = await this.confirmDatabaseStopped(services.database);
    if (!services.confirmed || !orphans.confirmed || !databaseStopped) {
      // A process or database VM of the stack could not be stopped or told apart, so it may
      // still run: the stack stays this app's to stop, and the start waits for a try that
      // can reach it.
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
        await pullDatabaseImage({
          run: this.deps.run,
          stackDir: this.deps.stackDir,
          env: this.baseEnv(),
          cli: resolved.cli,
          signal: runtimeDeps.signal,
          timeoutMs: IMAGE_PULL_TIMEOUT_MS,
          onLine: (line) => this.push({ type: "output", line }),
        });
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
    const databasePort = await ensureDatabase({
      run: this.deps.run,
      stackDir: this.deps.stackDir,
      env: this.baseEnv(),
      runtime,
      ports,
      portsFile: this.dir(NATIVE_PORTS_FILE),
      password,
      portFree,
      allocate,
      signal,
    });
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
    await recordDatabaseRuntime(this.databaseRuntimeFile(), runtime.cli, postgres.pid ?? null);
    await ready.catch((error: Error) => {
      throw new StartFailure(servicesFailed(), [...postgres.tail, error.message]);
    });
    await waitForDatabasePort({
      port: databasePort,
      signal,
      answers: this.deps.databaseAnswers ?? postgresAnswers,
      sleep: this.deps.sleep ?? defaultSleep,
      retryIntervalMs: HEALTH_POLL_INTERVAL_MS,
    });

    const at = (login: string, secret: string) =>
      `postgres://${encodeURIComponent(login)}:${encodeURIComponent(secret)}@127.0.0.1:${databasePort}/${encodeURIComponent(database)}`;
    if (moving && this.deps.importFromDocker) {
      try {
        // A retry restores into an empty database again; the Docker stack is untouched.
        await psql({
          run: this.deps.run,
          stackDir: this.deps.stackDir,
          env: this.baseEnv(),
          cli: runtime.cli,
          database: "postgres",
          sql: `DROP DATABASE IF EXISTS ${database} WITH (FORCE);\nCREATE DATABASE ${database};\n`,
          signal,
        });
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
      await clearDatabaseRuntime(this.databaseRuntimeFile());
      return true;
    }
    const record = await readDatabaseRuntime(this.databaseRuntimeFile());
    const cli = record?.cli ?? (database.outcome === null ? null : database.cli);
    if (cli === null || cli === "") return true;
    const stopped = await stopDatabaseThroughRuntime({
      run: this.deps.run,
      stackDir: this.deps.stackDir,
      env: this.baseEnv(),
      cli,
    });
    if (stopped) await clearDatabaseRuntime(this.databaseRuntimeFile());
    return stopped;
  }

  private databaseRuntimeFile() {
    return this.dir("run", DATABASE_RUNTIME_FILE);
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
    const recordFile = this.databaseRuntimeFile();
    let confirmed = true;
    for (const file of files) {
      const pidFile = this.dir("run", file);
      const pid = Number.parseInt((await readPrivateFile(pidFile, 32)) ?? "", 10);
      if (!Number.isInteger(pid) || pid <= 1 || processGone(pid)) {
        await rm(pidFile, { force: true });
        continue;
      }
      const command = await commandOf({
        run: this.deps.run,
        stackDir: this.deps.stackDir,
        env: this.baseEnv(),
        pid,
        signal,
      });
      if (command === null) {
        // The process cannot be told apart from one of ours, so it is not written off.
        confirmed = false;
        continue;
      }
      // An attach process of this stack's database is told apart by evidence of this
      // installation alone: the record of its start, or the runtime bundled inside this
      // stack's own directory. A command that merely carries the attach flag names another
      // installation's database just as well, and a CLI read out of a `ps` line is never run.
      const database = await databaseAttach({
        command,
        pid,
        recordFile,
        runtimeDir: this.dir("runtime"),
      });
      if (database === null && !namesStackPath(command, this.deps.stackDir)) {
        // The pid now names a process of another program; the record is stale, not owned.
        await rm(pidFile, { force: true });
        continue;
      }
      // The attach process's exact CLI goes on record before any signal goes out: a stop the
      // process stays through, or one it survives only to leave on its own afterwards, must
      // still leave the VM stoppable, and the record is then the only thing that names the
      // runtime to stop it through. Until the VM's stop is confirmed, the record stays.
      if (database !== null) await recordDatabaseRuntime(recordFile, database.cli, pid);
      const outcome = await killAndWait({
        sleep: this.deps.sleep ?? defaultSleep,
        pid,
        stopSignal: database !== null || file === "postgres.pid" ? "SIGINT" : "SIGTERM",
        signal,
      });
      if (outcome === "stayed") {
        confirmed = false;
        continue;
      }
      // SIGINT handed to the database's own CLI stops the VM with the process; SIGKILL cannot
      // pass anything on, so the VM is then stopped through the very runtime that ran it,
      // named by the record the signal went behind.
      if (database !== null) {
        if (
          outcome === "forced" &&
          !(await stopDatabaseThroughRuntime({
            run: this.deps.run,
            stackDir: this.deps.stackDir,
            env: this.baseEnv(),
            cli: database.cli,
          }))
        ) {
          confirmed = false;
          continue;
        }
        await clearDatabaseRuntime(recordFile);
      }
      await rm(pidFile, { force: true });
    }
    return { confirmed };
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
    if (!Number.isInteger(pid) || pid <= 1 || processGone(pid)) return false;
    const command = await commandOf({
      run: this.deps.run,
      stackDir: this.deps.stackDir,
      env: this.baseEnv(),
      pid,
      signal: new AbortController().signal,
    });
    return command !== null && namesStackPath(command, this.deps.stackDir);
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
