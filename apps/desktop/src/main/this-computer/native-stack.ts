// This computer without Docker: API, worker and web run locally, Postgres and bot computers run
// as VMs through the `local-vm` sandbox provider, driving the same setup state as Docker.
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import type {
  DesktopLocalStackPhase,
  DesktopLocalStackState,
  DesktopUpdateState,
} from "@rakazo/contracts";
import type { ForkNode } from "@rakazo/core/node/node-process";
import { STOP_WITH_COMPUTERS_SIGNAL } from "@rakazo/core/node/shutdown-signals";
import { bestEffort } from "@rakazo/logging";
import { t } from "../i18n.js";
import { readPrivateFile, writePrivateFile } from "../setup/setup-store.js";
import type { RunDocker } from "./docker-cli.js";
import type { StackAliasDeps } from "./local-stack.js";
import {
  allocateLoopbackPort,
  defaultSleep,
  ensureStackEnv,
  ensureStackToken,
  initialStackState,
  portFreeOnLoopback,
  readStackToken,
  STACK_ENV_TEMPLATE,
  STACK_HEALTH_TIMEOUT_MS,
  STACK_OUTPUT_LINES,
  STACK_WEB_URL_FILE,
  StackLifecycle,
  StartFailure,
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
  pruneComputerImages,
  pruneRuntimes,
  RuntimeTooOldError,
  resolveContainerRuntime,
} from "./mac-runtime.js";
import type { Launch, ServiceSpec, SpawnProcess } from "./native-stack-processes.js";
import { runNode, Service, spawnProcess } from "./native-stack-processes.js";
import { nativePhoneAccessMatches, resolveNativePhoneAccessEnv } from "./phone-access.js";
import { desktopServerEnv } from "./stack-config.js";

/** Phases between `up-start` and a stop or failure, while the stack runs or restarts. */
const ACTIVE_PHASES = new Set<DesktopLocalStackPhase>(["starting", "waiting-healthy", "ready"]);
export const NATIVE_PORTS_FILE = ".native-ports";
/** The database VM, its network and its volume; computers are `rakazo-<uuid>` with a bot label. */
export const DATABASE_CONTAINER = "rakazo-postgres";
/** The image and digest Compose runs, so both stacks run the same database. */
export const POSTGRES_IMAGE =
  "postgres:16@sha256:e17e86066e5ef83e0952a9347f5c792b7ece00972e2aa787a6986f471b3dd3d5";
const VM_PLATFORM = "linux/arm64";
/** Without a platform, the runtime also fetches and unpacks the amd64 image. */
const PULL_IMAGE = ["image", "pull", "--platform", VM_PLATFORM, "--progress", "plain"];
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
/** The VM logs ready before its published port reliably carries connections, so the host asks too. */
const DATABASE_ANSWER_ATTEMPTS = 30;
const DATABASE_ANSWER_TIMEOUT_MS = 1_000;
/** Postgres's SSLRequest: a length of 8 and the code 80877103, answered with one byte, S or N. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);
const MIGRATE_TIMEOUT_MS = 10 * 60_000;
const CLI_TIMEOUT_MS = 60_000;
const IMAGE_PULL_TIMEOUT_MS = 60 * 60_000;
const STOP_GRACE_MS = 10_000;
/** Longer than the worker's own limits: a minute for its jobs, then three for its computers. */
const WORKER_SHUTDOWN_GRACE_MS = 5 * 60_000;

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

interface NativePorts {
  postgres?: number;
  api?: number;
  /** Which runtime holds the database's volume: our own copy, or one the person runs. */
  database?: "ours" | "theirs";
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

export interface NativeStackDeps extends StackAliasDeps {
  stackDir: string;
  resourceDir: string;
  localWebUrl: string;
  imageTag: string;
  serverBundle: ServerBundle;
  /** Runs the server's JavaScript: in Electron's utility processes, or in Node itself. */
  forkNode: ForkNode;
  env: NodeJS.ProcessEnv;
  uid: number;
  hostComputer?: { url: string; token: string };
  run: RunDocker;
  fetch: Fetch;
  exists: (file: string) => boolean;
  probe: (url: string, signal: AbortSignal, token: string) => Promise<string | null>;
  randomHex: (bytes: number) => string;
  onState?: (state: DesktopLocalStackState) => void;
  /** Set once the person agreed to move a Docker stack; reruns into a new database until it completes. */
  importFromDocker?: (target: DockerImportTarget) => Promise<void>;
  spawn?: SpawnProcess;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  databaseAnswers?: (port: number, signal: AbortSignal) => Promise<void>;
  portFree?: (port: number) => Promise<boolean>;
  allocatePort?: () => Promise<number>;
  detectLanIp?: () => string | null;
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

const downloadFailed = () =>
  t("Downloading Rakazo failed. Check the internet connection, then retry.");
const servicesFailed = () =>
  t("Rakazo services did not start. Check the output below, then retry.");

export class NativeStackController extends StackLifecycle {
  private background: AbortController | null = null;
  private services: Service[] = [];
  private reclaimed = false;
  private quitStop: Promise<void> | "done" | null = null;
  /** The app version a downloaded update installs, whose server bundle is fetched ahead. */
  private nextVersion: string | null = null;
  private prefetch: { done: Promise<void>; abort: AbortController } | null = null;
  private pruning: Promise<void> = Promise.resolve();
  private appliedPhoneAccess: string | null = null;

  constructor(private readonly deps: NativeStackDeps) {
    super(deps.imageTag, deps.localWebUrl, deps.onState, deps);
  }

  /** True while any server process of this app is running, so quitting must stop them first. */
  hasProcesses(): boolean {
    return this.services.some((service) => service.alive);
  }

  /** Processes stop with the app, so only ones this session still runs need the off-switch.
   * From `up-start` until a stop or failure, the stack is up or coming back: Postgres may
   * start before the next phase change, and a crashed service waits out its restart delay
   * with no phase change at all. */
  managedStackRunning(): boolean {
    return this.reclaimed || this.hasProcesses() || ACTIVE_PHASES.has(this.current.phase);
  }

  stopBeforeQuit(): Promise<void> | null {
    if (this.quitStop === "done") return null;
    if (this.quitStop !== null) return this.quitStop;
    if (!this.reclaimed && !this.hasProcesses()) return null;
    // Let the app finish quitting after this stop attempt.
    this.quitStop = bestEffort("stop native stack before quitting", this.stop()).then(() => {
      this.quitStop = "done";
    });
    return this.quitStop;
  }

  protected recordAliasOwnership() {
    // A stack from this session is already stopped through its service handles.
    if (this.services.length === 0) this.reclaimed = true;
  }

  /** Only processes this app started count: an orphan from a crashed launch is replaced. */
  async matchesDesiredStack(): Promise<boolean> {
    const live = () =>
      !this.stopInFlight() &&
      this.current.phase === "ready" &&
      this.services.every((service) => service.alive);
    if (!live()) return false;
    const token = await readStackToken(this.deps.stackDir);
    if (token === null || !(await nativePhoneAccessMatches(this.deps, this.appliedPhoneAccess)))
      return false;
    try {
      const probed = await this.deps.probe(this.currentWebUrl, AbortSignal.timeout(2_000), token);
      // A stop that began during the probe will end the server it answered from.
      return probed === this.deps.imageTag && live();
    } catch {
      return false;
    }
  }

  /** Fetches the next app update's server bundle ahead while this stack is up. */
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

  /** Stops every process; the database, data and downloads stay for the next start. */
  protected async shutdown() {
    await this.stopServices({ withComputers: true });
    if (this.reclaimed) {
      await this.stopOrphans(new AbortController().signal);
      this.reclaimed = false;
    }
    this.prefetch?.abort.abort();
    this.appliedPhoneAccess = null;
    this.setState(initialStackState(this.deps.imageTag));
  }

  protected async attemptFailed(error: unknown, signal: AbortSignal) {
    // Only a stop or a quit aborts a start.
    await this.stopServices({ withComputers: signal.aborted });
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
    this.push({ type: "check-start" });
    await this.stopServices();
    for (const sub of ["runtime", "logs", "run", "data"]) {
      await mkdir(this.dir(sub), { recursive: true, mode: 0o700 });
    }
    this.push({ type: "prepare" });
    const template = await readFile(path.join(this.deps.resourceDir, STACK_ENV_TEMPLATE), "utf8");
    const stackEnv = await ensureStackEnv(this.deps.stackDir, template, this.deps.randomHex);
    const stackToken = await ensureStackToken(this.deps.stackDir, this.deps.randomHex);
    await this.stopOrphans(signal);
    this.reclaimed = false;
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
    const computerImage = `${stackEnv.get("RAKAZO_COMPUTER_IMAGE") || COMPUTER_IMAGE}:${this.deps.imageTag}`;
    const ports = await this.ports();
    let server: { dir: string; manifest: ServerManifest };
    let runtime: ContainerRuntime;
    const resolving = (installers.containerRuntime ?? resolveContainerRuntime)({
      ...runtimeDeps,
      uid: this.deps.uid,
      exists: this.deps.exists,
      appRoot: this.dir("vm"),
      logRoot: this.dir("vm-logs"),
      keepOurs: ports.database === "ours",
    }).then(async (resolved) => {
      await pruneComputerImages(runtimeDeps, resolved.cli, computerImage);
      await this.pullDatabaseImage(resolved.cli, runtimeDeps.signal);
      return resolved;
    });
    const install = installers.server ?? installServerBundle;
    const bundle = () => install(runtimeDeps, this.deps.serverBundle);
    // After the first start, old computer images go first: they may have filled the disk.
    const installs = [ports.database ? resolving.then(bundle) : bundle(), resolving] as const;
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
    await postgres
      .waitForLine(
        (line) => {
          listening ||= line.includes(POSTGRES_LISTENING);
          return listening && line.includes(POSTGRES_READY);
        },
        POSTGRES_READY_TIMEOUT_MS,
        signal,
      )
      .catch((error: Error) => {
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
    const migrated = await runNode(
      this.deps.forkNode,
      {
        file: path.join(server.dir, server.manifest.entrypoints.migrate),
        args: [],
        cwd: server.dir,
        env: {
          ...this.nodeEnv(),
          DATABASE_URL: databaseUrl,
          DATABASE_MIGRATION_URL: at(user, password),
          RAKAZO_DB_PACKAGE_DIR: path.join(server.dir, "packages", "db"),
        },
      },
      {
        timeoutMs: MIGRATE_TIMEOUT_MS,
        signal,
        onLine: (line) => this.push({ type: "output", line }),
      },
    );
    if (migrated !== 0) throw new StartFailure(servicesFailed());

    ports.api = await choosePort(ports.api, portFree, allocate, [databasePort]);
    await writePrivateFile(this.dir(NATIVE_PORTS_FILE), JSON.stringify(ports));
    const webPort = Number(new URL(this.currentWebUrl).port);
    const chosenWeb = await choosePort(webPort, portFree, allocate, [databasePort, ports.api]);
    if (chosenWeb !== webPort) this.currentWebUrl = `http://127.0.0.1:${chosenWeb}`;
    await writePrivateFile(this.dir(STACK_WEB_URL_FILE), this.currentWebUrl);

    const phoneNet = await resolveNativePhoneAccessEnv(this.deps, this.currentWebUrl, stackEnv);
    const appEnv = this.appEnv(stackEnv, {
      DATABASE_URL: databaseUrl,
      LOCAL_VM_CLI: runtime.cli,
      LOCAL_VM_COMPUTER_IMAGE: computerImage,
      RAKAZO_DESKTOP_STACK_TOKEN: stackToken,
      ...phoneNet.apiEnv,
    });
    const entry = (name: keyof ServerManifest["entrypoints"]) =>
      path.join(server.dir, server.manifest.entrypoints[name]);
    const node = (name: string, file: string, env: Record<string, string>, execArgv?: string[]) =>
      this.service(
        { name, command: file, args: [], cwd: server.dir, env, stopSignal: "SIGTERM" },
        () => this.deps.forkNode({ file, args: [], cwd: server.dir, env, execArgv }),
      );
    const api = node("api", entry("api"), {
      ...appEnv,
      API_HOST: "127.0.0.1",
      API_PORT: String(ports.api),
      AUTH_PASSWORD_ENABLED: stackEnv.get("AUTH_PASSWORD_ENABLED") || "true",
      AUTH_BREACHED_PASSWORD_CHECK_ENABLED:
        stackEnv.get("AUTH_BREACHED_PASSWORD_CHECK_ENABLED") || "false",
    });
    // Busy runs allocate fast; a larger young generation cuts the worker's garbage collection.
    const worker = node("worker", entry("worker"), appEnv, ["--max-semi-space-size=64"]);
    const web = node("web", entry("web"), {
      ...this.nodeEnv(),
      ...Object.fromEntries(
        WEB_ENV.flatMap((name) => {
          const value = stackEnv.get(name);
          return value ? [[name, value]] : [];
        }),
      ),
      API_PROXY_TARGET: `http://127.0.0.1:${ports.api}`,
      SCREEN_PROXY_SECRET: stackEnv.get("SCREEN_PROXY_SECRET") ?? "",
      ...phoneNet.webEnv,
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
    let pollMs = 100;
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
        this.appliedPhoneAccess = phoneNet.identity;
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
      await sleep(pollMs, signal);
      pollMs = Math.min(pollMs * 2, HEALTH_POLL_INTERVAL_MS);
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
          VM_PLATFORM,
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
    const pulled = await this.deps.run(cli, [...PULL_IMAGE, POSTGRES_IMAGE], {
      ...options,
      timeoutMs: IMAGE_PULL_TIMEOUT_MS,
      onLine: (line) => this.push({ type: "output", line }),
    });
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

  private service(spec: ServiceSpec, launch?: Launch): Service {
    const service = new Service(spec, {
      launch:
        launch ?? ((each) => (this.deps.spawn ?? spawnProcess)(each.command, each.args, each)),
      logDir: this.dir("logs"),
      runDir: this.dir("run"),
      // Before the stack is ready a crash fails the start instead.
      onCrash: () => this.current.phase === "ready",
    });
    this.services.push(service);
    return service;
  }

  private async stopServices({ withComputers = false } = {}) {
    this.background?.abort();
    this.background = null;
    const services = this.services;
    const stop = (names: string[], ...how: Parameters<Service["stop"]>) =>
      Promise.all(
        services.filter(({ spec }) => names.includes(spec.name)).map((each) => each.stop(...how)),
      );
    if (withComputers) {
      // The API runs chat turns too, and one still going could start a stopped computer again.
      await stop(["api", "web"]);
      await stop(["worker"], WORKER_SHUTDOWN_GRACE_MS, STOP_WITH_COMPUTERS_SIGNAL);
    } else await stop(["api", "worker", "web"]);
    await stop(["postgres"], 30_000);
    // A quit during shutdown must still see the database until it stops.
    this.services = [];
  }

  /** A launch that crashed can leave its processes running; stop any whose command is ours. */
  private async stopOrphans(signal: AbortSignal) {
    const files = await readdir(this.dir("run")).catch(() => [] as string[]);
    // As in a normal stop, the database goes last: a worker that loses it first stops slowly.
    files.sort((a, b) => Number(a === "postgres.pid") - Number(b === "postgres.pid"));
    for (const file of files) {
      if (!file.endsWith(".pid")) continue;
      const pidFile = this.dir("run", file);
      const pid = Number.parseInt((await readPrivateFile(pidFile, 32)) ?? "", 10);
      if (Number.isInteger(pid) && pid > 1) {
        const command = await this.deps.run(
          "/bin/ps",
          ["-ww", "-o", "command=", "-p", String(pid)],
          {
            cwd: this.deps.stackDir,
            env: this.baseEnv(),
            timeoutMs: 5_000,
            signal,
          },
        );
        if (command.code === 0 && command.stdout.includes(this.deps.stackDir + path.sep)) {
          const stopSignal = file === "postgres.pid" ? "SIGINT" : "SIGTERM";
          await this.killAndWait(pid, stopSignal, signal);
        }
      }
      await rm(pidFile, { force: true });
    }
  }

  private async killAndWait(pid: number, stopSignal: NodeJS.Signals, signal: AbortSignal) {
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const sleep = this.deps.sleep ?? defaultSleep;
    try {
      process.kill(pid, stopSignal);
    } catch {
      return;
    }
    for (let waited = 0; alive() && waited < STOP_GRACE_MS && !signal.aborted; waited += 250) {
      await sleep(250, signal);
    }
    if (alive()) process.kill(pid, "SIGKILL");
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
      .run(cli, [...PULL_IMAGE, image], {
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

  /** The server reads no `.env` of its own. */
  private nodeEnv(): Record<string, string> {
    return {
      ...this.baseEnv(),
      NODE_COMPILE_CACHE: this.dir("node-compile-cache"),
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
      ...desktopServerEnv(stackEnv, "native"),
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
