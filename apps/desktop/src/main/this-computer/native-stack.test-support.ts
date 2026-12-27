import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import type { ForkNode, NodeProcess } from "@rakazo/core/node/node-process";
import type { RunDockerResult } from "./docker-cli.js";
import { USER_CONTAINER_CLI } from "./mac-runtime.js";
import type { NativeStackDeps } from "./native-stack.js";
import { DATABASE_CONTAINER, POSTGRES_IMAGE } from "./native-stack.js";
import type { SpawnProcess } from "./native-stack-processes.js";

export const STACK_ENV = `POSTGRES_USER=rakazo
POSTGRES_PASSWORD=
POSTGRES_DB=rakazo
POSTGRES_APP_PASSWORD=
BETTER_AUTH_SECRET=
ENCRYPTION_KEY=
SCREEN_PROXY_SECRET=
SANDBOX_SUPERVISOR_TOKEN=
SANDBOX_PROVIDER=docker
`;

export class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  readonly signals: string[] = [];
  killFailure: Error | null = null;
  exitGate: Promise<void> | null = null;
  constructor(
    readonly pid: number | undefined,
    readonly args: string[],
    readonly env: Record<string, string>,
  ) {
    super();
  }
  kill(signal = "SIGTERM") {
    this.signals.push(signal);
    if (this.killFailure !== null) {
      const failure = this.killFailure;
      this.killFailure = null;
      throw failure;
    }
    this.exit();
    return true;
  }
  exit() {
    if (this.exitCode !== null) return;
    if (this.exitGate !== null) {
      void this.exitGate.then(() => this.exit());
      this.exitGate = null;
      return;
    }
    this.exitCode = 0;
    queueMicrotask(() => this.emit("exit", 0, null));
  }
  /** What Node does when the binary cannot be spawned: `error` and `close`, never `exit`. */
  failToSpawn() {
    queueMicrotask(() => {
      this.emit("error", new Error("spawn ENOENT"));
      this.emit("close", -2, null);
    });
  }
}

/** What the computer runtime holds between launches: the database VM and its image. */
export function fakeRuntime() {
  return {
    running: false,
    installRoot: "",
    appRoot: "",
    statusOutput: undefined as string | undefined,
    image: false,
    database: null as { running: boolean; port: number; fresh: boolean } | null,
    databaseLabels: {} as Record<string, string>,
    listening: false,
    containers: [] as { id: string; state: string; labels?: Record<string, string> }[],
    failSystemStop: false,
    probeFails: false,
    fetchFails: false,
    startGate: undefined as Promise<void> | undefined,
    stopGate: undefined as Promise<void> | undefined,
    onDatabaseStop: undefined as (() => void) | undefined,
    calls: [] as {
      binary: string;
      args: string[];
      databaseRunning: boolean | undefined;
    }[],
  };
}

type FakeRuntime = ReturnType<typeof fakeRuntime>;

export function fakeProcesses(
  runtime: FakeRuntime,
  onMigrate?: (args: string[], env: Record<string, string>) => void,
) {
  const children: FakeChild[] = [];
  let nextPid = 1000;
  const spawn: SpawnProcess = (_command, args, options) => {
    const child = new FakeChild(nextPid++, args, options.env);
    children.push(child);
    if (args.join(" ") === `start --attach ${DATABASE_CONTAINER}`) {
      const database = runtime.database;
      if (database) database.running = true;
      child.once("exit", () => {
        if (database) database.running = false;
        runtime.listening = false;
        runtime.onDatabaseStop?.();
      });
      setImmediate(() => {
        // A new volume is first initialized on a socket-only server that also reports ready.
        if (database?.fresh)
          child.stdout.write("LOG:  database system is ready to accept connections\n");
        setImmediate(() => {
          if (database) database.fresh = false;
          runtime.listening = true;
          child.stdout.write('LOG:  listening on IPv4 address "0.0.0.0", port 5432\n');
          child.stdout.write("LOG:  database system is ready to accept connections\n");
        });
      });
    }
    return child as unknown as ChildProcess;
  };
  /** The migration runs to completion; the API, worker and web server keep running. */
  const forkNode: ForkNode = (script) => {
    const args = [...(script.execArgv ?? []), script.file!, ...script.args];
    const env = script.env as Record<string, string>;
    if (!script.file?.endsWith("migrate-database.js"))
      return spawn("node", args, { cwd: script.cwd, env }) as unknown as NodeProcess;
    onMigrate?.(args, env);
    const child = new FakeChild(nextPid++, args, env);
    setImmediate(() => {
      child.exitCode = 0;
      child.stdout.end();
      child.stderr.end();
      child.emit("close", 0, null);
    });
    return child as unknown as NodeProcess;
  };
  return { children, spawn, forkNode };
}

export const dockerOk = (stdout = ""): RunDockerResult => ({ code: 0, stdout, stderr: "" });
export const dockerFail = (code = 1, stderr = "failed"): RunDockerResult => ({
  code,
  stdout: "",
  stderr,
});

/** Runtime CLI commands the database and image fakes answer the same way in every suite. */
export function fakeRuntimeCli(runtime: FakeRuntime, args: string[]): RunDockerResult | undefined {
  const command = args.join(" ");
  if (command === `inspect ${DATABASE_CONTAINER}`) {
    const database = runtime.database;
    if (!database) return dockerFail(1, `Error: container not found: ${DATABASE_CONTAINER}`);
    return dockerOk(
      JSON.stringify([
        {
          configuration: { publishedPorts: [{ containerPort: 5432, hostPort: database.port }] },
          status: { state: database.running ? "running" : "stopped" },
        },
      ]),
    );
  }
  if (command === `image inspect ${POSTGRES_IMAGE}`)
    return runtime.image ? dockerOk() : dockerFail(1, "not found");
  if (args[0] === "image" && args[1] === "pull") {
    if (args.at(-1) === POSTGRES_IMAGE) runtime.image = true;
    return dockerOk();
  }
  if (args[0] === "create") {
    const publish = args[args.indexOf("--publish") + 1] ?? "";
    runtime.database = { running: false, port: Number(publish.split(":")[1]), fresh: true };
    return dockerOk();
  }
  if (args[0] === "rm") {
    if (args.at(-1) === DATABASE_CONTAINER) runtime.database = null;
    return dockerOk();
  }
  if (args[0] === "stop") {
    if (runtime.database) runtime.database.running = false;
    return dockerOk();
  }
  return undefined;
}

type ContainerRuntimeInstaller = NonNullable<
  NonNullable<NativeStackDeps["installers"]>["containerRuntime"]
>;

export function nativeStackTestDeps(
  input: {
    stackDir: string;
    resourceDir: string;
    runtime: FakeRuntime;
    run: NativeStackDeps["run"];
    spawn: SpawnProcess;
    forkNode: ForkNode;
    allocatePort: () => Promise<number>;
    containerRuntime?: ContainerRuntimeInstaller;
  },
  overrides: Partial<NativeStackDeps> = {},
): NativeStackDeps {
  return {
    stackDir: input.stackDir,
    resourceDir: input.resourceDir,
    localWebUrl: "http://127.0.0.1:5173",
    imageTag: "v1.0.0",
    serverBundle: { version: "1.0.0", file: "/bundle.tar.xz" },
    forkNode: input.forkNode,
    env: { HOME: "/Users/someone" },
    uid: 501,
    run: input.run,
    fetch: async () => new Response("{}", { status: input.runtime.fetchFails ? 503 : 200 }),
    exists: existsSync,
    probe: async () => (input.runtime.probeFails ? null : "v1.0.0"),
    randomHex: (bytes) => "cd".repeat(bytes),
    spawn: input.spawn,
    sleep: async () => undefined,
    databaseAnswers: async () => undefined,
    portFree: async () => true,
    allocatePort: input.allocatePort,
    installers: {
      server: async () => ({
        dir: "/runtime/server-1.0.0/rakazo-server",
        manifest: {
          version: "1.0.0",
          entrypoints: {
            api: "apps/api/dist/index.js",
            worker: "apps/worker/dist/index.js",
            web: "apps/web/dist-server/index.js",
            migrate: "apps/api/dist/cli/migrate-database.js",
          },
        },
      }),
      containerRuntime:
        input.containerRuntime ??
        (async () => ({
          cli: USER_CONTAINER_CLI,
          ours: false,
        })),
    },
    ...overrides,
  };
}
