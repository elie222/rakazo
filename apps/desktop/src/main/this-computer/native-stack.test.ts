import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo, Socket } from "node:net";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { stackIdentityProof } from "@rakazo/core/node/desktop-stack-identity";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunDocker } from "./docker-cli.js";
import { STACK_ENV_TEMPLATE, STACK_WEB_URL_FILE } from "./local-stack.js";
import { DownloadError } from "./mac-runtime.js";
import type { NativeStackDeps, SpawnProcess } from "./native-stack.js";
import {
  choosePort,
  DATABASE_CONTAINER,
  DATABASE_RUNTIME_FILE,
  NATIVE_PORTS_FILE,
  NativeStackController,
  POSTGRES_IMAGE,
  postgresAnswers,
  restartDelay,
} from "./native-stack.js";
import { watchKills } from "./process-kill.test-support.js";
import { STACK_TOKEN_FILE } from "./stack-identity.js";
import { stackStopAvailable } from "./stop-local-stack.js";

const TEMPLATE = `POSTGRES_USER=rakazo
POSTGRES_PASSWORD=
POSTGRES_DB=rakazo
POSTGRES_APP_PASSWORD=
BETTER_AUTH_SECRET=
ENCRYPTION_KEY=
SCREEN_PROXY_SECRET=
SANDBOX_SUPERVISOR_TOKEN=
SANDBOX_PROVIDER=docker
OPENROUTER_API_KEY=sk-or-test
`;

class FakeChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  readonly signals: string[] = [];
  constructor(
    readonly pid: number | undefined,
    readonly args: string[],
    readonly env: Record<string, string>,
  ) {
    super();
  }
  kill(signal = "SIGTERM") {
    this.signals.push(signal);
    this.exit();
    return true;
  }
  exit() {
    if (this.exitCode !== null) return;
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

let stackDir: string;
let resourceDir: string;
beforeEach(async () => {
  const root = await mkdtemp(path.join(tmpdir(), "rakazo-native-"));
  stackDir = path.join(root, "stack");
  resourceDir = path.join(root, "resources");
  await mkdir(resourceDir, { recursive: true });
  await writeFile(path.join(resourceDir, STACK_ENV_TEMPLATE), TEMPLATE);
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(path.dirname(stackDir), { recursive: true, force: true });
});

const CLI = "/usr/local/bin/container";

/** What the computer runtime holds between launches: the database VM and its image. */
function fakeRuntime() {
  return {
    image: false,
    database: null as { running: boolean; port: number; fresh: boolean } | null,
    listening: false,
  };
}

function harness(
  overrides: Partial<NativeStackDeps> = {},
  runtime: ReturnType<typeof fakeRuntime> = fakeRuntime(),
) {
  const children: FakeChild[] = [];
  const runs: {
    binary: string;
    args: string[];
    env: Record<string, string>;
    input?: string;
    listening: boolean;
  }[] = [];
  let nextPid = 1000;
  let nextPort = 40000;
  const spawn: SpawnProcess = (_command, args, options) => {
    const child = new FakeChild(nextPid++, args, options.env);
    children.push(child);
    if (args.join(" ") === `start --attach ${DATABASE_CONTAINER}`) {
      const database = runtime.database;
      if (database) database.running = true;
      child.once("exit", () => {
        if (database) database.running = false;
        runtime.listening = false;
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
  const run: RunDocker = async (binary, args, options) => {
    runs.push({
      binary,
      args,
      env: options.env,
      input: options.input,
      listening: runtime.listening,
    });
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    // The command a pid of this stack runs, as `ps` would name it to an orphan check.
    if (binary === "/bin/ps")
      return ok(` ${String(args.at(-1))} node ${stackDir}/apps/web/dist-server/index.js\n`);
    if (binary !== CLI) return ok();
    const command = args.join(" ");
    if (command === `inspect ${DATABASE_CONTAINER}`) {
      const database = runtime.database;
      if (!database)
        return { code: 1, stdout: "", stderr: `Error: container not found: ${DATABASE_CONTAINER}` };
      return ok(
        JSON.stringify([
          {
            configuration: { publishedPorts: [{ containerPort: 5432, hostPort: database.port }] },
            status: { state: database.running ? "running" : "stopped" },
          },
        ]),
      );
    }
    if (command === `image inspect ${POSTGRES_IMAGE}`)
      return runtime.image ? ok() : { code: 1, stdout: "", stderr: "not found" };
    if (args[0] === "image" && args[1] === "pull" && args.at(-1) === POSTGRES_IMAGE)
      runtime.image = true;
    if (args[0] === "create") {
      const publish = args[args.indexOf("--publish") + 1] ?? "";
      runtime.database = { running: false, port: Number(publish.split(":")[1]), fresh: true };
    }
    if (args[0] === "rm") runtime.database = null;
    if (args[0] === "stop" && runtime.database) runtime.database.running = false;
    return ok();
  };
  const deps: NativeStackDeps = {
    stackDir,
    resourceDir,
    localWebUrl: "http://127.0.0.1:5173",
    imageTag: "v1.0.0",
    serverBundle: { version: "1.0.0", file: "/bundle.tar.xz" },
    nodeBinary: "/Applications/Rakazo.app/Contents/MacOS/Rakazo",
    env: { HOME: "/Users/someone", OPENAI_API_KEY: "from-the-shell" },
    uid: 501,
    run,
    fetch: async () => new Response("{}"),
    exists: existsSync,
    probe: async () => "v1.0.0",
    proveIdentity: async () => [],
    randomHex: (bytes) => "cd".repeat(bytes),
    spawn,
    sleep: async () => undefined,
    databaseAnswers: async () => undefined,
    portFree: async () => true,
    allocatePort: async () => nextPort++,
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
      containerRuntime: async () => ({ cli: CLI, ours: false }),
    },
    ...overrides,
  };
  const byName = (entry: string) =>
    children.filter((child) => child.args.some((arg) => arg.endsWith(entry)));
  const commands = () =>
    runs.filter((call) => call.binary === CLI).map((call) => call.args.slice(0, 2).join(" "));
  return { deps, children, runs, byName, commands, runtime };
}

describe("restartDelay", () => {
  it("backs off from one second to a thirty second ceiling", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(restartDelay)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
    ]);
  });
});

describe("choosePort", () => {
  it("keeps a saved free port and replaces a taken one", async () => {
    const allocate = async () => 45000;
    await expect(choosePort(41000, async () => true, allocate)).resolves.toBe(41000);
    await expect(choosePort(41000, async () => false, allocate)).resolves.toBe(45000);
    await expect(choosePort(undefined, async () => true, allocate)).resolves.toBe(45000);
    await expect(choosePort(80, async () => true, allocate)).resolves.toBe(45000);
  });
});

describe("NativeStackController", () => {
  it("fills in CLI locations missing from the inherited PATH for the API and worker", async () => {
    const { deps, byName } = harness({
      env: {
        HOME: "/Users/someone",
        PATH: "/custom/bin:/usr/bin::/bin:/custom/bin:/usr/sbin:/sbin",
      },
    });
    const controller = new NativeStackController(deps);
    expect((await controller.start()).phase).toBe("ready");
    await controller.stop();

    for (const name of ["apps/api/dist/index.js", "apps/worker/dist/index.js"]) {
      expect(byName(name)[0]?.env.PATH?.split(":")).toEqual([
        "/custom/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
        "/Users/someone/.local/bin",
        "/opt/homebrew/bin",
        "/usr/local/bin",
      ]);
    }
  });

  it("uses the PATH set in stack/.env for the API and worker", async () => {
    await mkdir(stackDir, { recursive: true });
    await writeFile(path.join(stackDir, ".env"), `${TEMPLATE}PATH=/configured/bin:/usr/bin\n`);
    const { deps, byName } = harness();
    const controller = new NativeStackController(deps);
    expect((await controller.start()).phase).toBe("ready");
    await controller.stop();

    for (const name of ["apps/api/dist/index.js", "apps/worker/dist/index.js"]) {
      expect(byName(name)[0]?.env.PATH).toBe("/configured/bin:/usr/bin");
    }
  });

  it("offers the stop item from the moment start begins, before Postgres is up", async () => {
    const { deps } = harness({
      hostComputer: { url: "http://127.0.0.1:47000", token: "host-token" },
    });
    // What the menu sees each time a phase change rebuilds it.
    const seen: { phase: string; running: boolean }[] = [];
    const controller: NativeStackController = new NativeStackController({
      ...deps,
      onState: (state) =>
        seen.push({ phase: state.phase, running: controller.managedStackRunning() }),
    });
    await controller.start();
    expect(seen.find((entry) => entry.phase === "starting")).toEqual({
      phase: "starting",
      running: true,
    });
    await controller.stop();
    expect(controller.managedStackRunning()).toBe(false);
  });

  it("does not offer a stack that is stopping for reuse", async () => {
    const { deps } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const stopping = controller.stop();
    await expect(controller.matchesDesiredStack()).resolves.toBe(false);
    await stopping;
  });

  it("does not offer a stack on another image for reuse, though its address is still its own", async () => {
    const { deps } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const watch = watchKills();
    try {
      await expect(controller.matchesDesiredStack()).resolves.toBe(true);

      // The server names the image of another release than the one the app wants.
      deps.probe = async () => "v0.9.9";
      await expect(controller.matchesDesiredStack()).resolves.toBe(false);
      // Asked about its own origin, it proves itself by the challenge, and its own running
      // web process stands behind the answer.
      await expect(controller.servesAddress(deps.localWebUrl)).resolves.toBe(true);
    } finally {
      watch.restore();
      await controller.stop();
    }
  });

  /** The pid files of the processes a crashed session of the app leaves behind in `run`. */
  const SURVIVORS: [string, number][] = [
    ["api.pid", 4210],
    ["worker.pid", 4211],
    ["postgres.pid", 4212],
    ["web.pid", 4213],
  ];

  async function leaveSurvivorPidFiles() {
    await mkdir(path.join(stackDir, "run"), { recursive: true, mode: 0o700 });
    for (const [name, pid] of SURVIVORS) {
      await writeFile(path.join(stackDir, "run", name), `${pid}\n`, { mode: 0o600 });
    }
  }

  /** The record of the database's attach process a crashed session of this app leaves in `run`. */
  async function leaveDatabaseRuntimeRecord(cli: string, pid: number) {
    await mkdir(path.join(stackDir, "run"), { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(stackDir, "run", DATABASE_RUNTIME_FILE),
      JSON.stringify({ cli, container: DATABASE_CONTAINER, pid }),
      { mode: 0o600 },
    );
  }

  /** Answers the `ps` question with the command of a process of this stack, so its pid may stop. */
  const psSeesStackProcess: RunDocker = async (binary, args) => ({
    code: 0,
    stdout:
      binary === "/bin/ps"
        ? ` ${String(args.at(-1))} node ${stackDir}/apps/web/dist-server/index.js\n`
        : "",
    stderr: "",
  });

  it("takes a stack a crashed session left running back, and its stop reaches its processes", async () => {
    const { deps } = harness({ probe: async () => "v0.9.9", run: psSeesStackProcess });
    await leaveSurvivorPidFiles();
    await writeFile(path.join(stackDir, STACK_TOKEN_FILE), `${"ab".repeat(32)}\n`, {
      mode: 0o600,
    });
    const onReuseConfirmed = vi.fn();
    const controller = new NativeStackController({
      ...deps,
      onReuseConfirmed,
      sleep: async () => undefined,
    });
    expect(controller.managedStackRunning()).toBe(false);

    const watch = watchKills();
    try {
      // The stack answers at its own origin by its challenge, behind its own running web
      // process, so it is this app's again, whatever image of an earlier release it runs. The
      // menu hears about the finding once.
      await expect(controller.servesAddress(deps.localWebUrl)).resolves.toBe(true);
      expect(controller.managedStackRunning()).toBe(true);
      expect(onReuseConfirmed).toHaveBeenCalledOnce();
      expect(stackStopAvailable("existing", controller.managedStackRunning())).toBe(true);
      // Not the image the app wants, so This computer brings it up to date, not reuses it.
      await expect(controller.matchesDesiredStack()).resolves.toBe(false);

      await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
    } finally {
      watch.restore();
    }
    // Every process of the crashed session was reached, the database last of all with its
    // own signal, and the pid files went with them.
    const firstSignal = new Map<number, string | number | undefined>();
    for (const kill of watch.kills)
      if (!firstSignal.has(kill.pid)) firstSignal.set(kill.pid, kill.signal);
    expect(Object.fromEntries(firstSignal)).toEqual({
      4210: "SIGTERM",
      4211: "SIGTERM",
      4213: "SIGTERM",
      4212: "SIGINT",
    });
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]);
    expect(controller.managedStackRunning()).toBe(false);
    await expect(controller.matchesDesiredStack()).resolves.toBe(false);
  });

  it("makes the one stop of a quit reach a stack reclaimed from a crashed session", async () => {
    const { deps } = harness({ probe: async () => "v0.9.9", run: psSeesStackProcess });
    await leaveSurvivorPidFiles();
    await writeFile(path.join(stackDir, STACK_TOKEN_FILE), `${"ab".repeat(32)}\n`, {
      mode: 0o600,
    });
    const controller = new NativeStackController({ ...deps, sleep: async () => undefined });
    // This session started nothing, so a quit before the reclaim has nothing to stop.
    expect(controller.hasProcesses()).toBe(false);
    expect(controller.stopBeforeQuit()).toBeNull();

    const watch = watchKills();
    try {
      // The stack answers at its own origin behind its own running web process, so it is this
      // app's again; taking it back is what gives the quit its one stop against it.
      await expect(controller.servesAddress(deps.localWebUrl)).resolves.toBe(true);
      expect(controller.managedStackRunning()).toBe(true);

      const first = controller.stopBeforeQuit();
      expect(first).not.toBeNull();
      await first;
      // The stop confirmed the reclaimed stack down, and a second quit event starts no
      // further stop against what the first one settled.
      expect(controller.managedStackRunning()).toBe(false);
      expect(controller.stopBeforeQuit()).toBeNull();
    } finally {
      watch.restore();
    }
    // The processes of the crashed session were reached, the database last of all with its
    // own signal, and the pid files went with them.
    const firstSignal = new Map<number, string | number | undefined>();
    for (const kill of watch.kills)
      if (!firstSignal.has(kill.pid)) firstSignal.set(kill.pid, kill.signal);
    expect(Object.fromEntries(firstSignal)).toEqual({
      4210: "SIGTERM",
      4211: "SIGTERM",
      4213: "SIGTERM",
      4212: "SIGINT",
    });
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]);
  });

  it("owns nothing on its own origin where another installation's server answers", async () => {
    // The pid files name pids another program holds now, so no process of this stack stands
    // behind the answer, and the server there proves nothing by the challenge either.
    const otherProgram: RunDocker = async (binary, args) => ({
      code: 0,
      stdout: binary === "/bin/ps" ? ` ${String(args.at(-1))} /bin/sh -c flip\n` : "",
      stderr: "",
    });
    const { deps } = harness({ probe: async () => null, run: otherProgram });
    await leaveSurvivorPidFiles();
    await writeFile(path.join(stackDir, STACK_TOKEN_FILE), `${"ab".repeat(32)}\n`, {
      mode: 0o600,
    });
    const onReuseConfirmed = vi.fn();
    const controller = new NativeStackController({ ...deps, onReuseConfirmed });
    const watch = watchKills();
    try {
      await expect(controller.servesAddress(deps.localWebUrl)).resolves.toBe(false);
    } finally {
      watch.restore();
    }

    expect(controller.managedStackRunning()).toBe(false);
    expect(onReuseConfirmed).not.toHaveBeenCalled();
    // Nothing was stopped: the pid files of the processes stand untouched.
    await expect(readdir(path.join(stackDir, "run"))).resolves.toHaveLength(SURVIVORS.length);
  });

  it("stops a reclaimed database through its runtime when SIGINT could not settle its process", async () => {
    // The pid file names the database's own runtime command, which carries no stack directory:
    // the case an orphan check that looks only for the directory skips, deleting the file over
    // a VM left running. The record of the start is what says the command is this stack's.
    const runtime = fakeRuntime();
    runtime.database = { running: true, port: 41000, fresh: false };
    const { deps, runs } = harness({ probe: async () => "v0.9.9" }, runtime);
    await leaveSurvivorPidFiles();
    await leaveDatabaseRuntimeRecord(CLI, 4212);
    await writeFile(path.join(stackDir, STACK_TOKEN_FILE), `${"ab".repeat(32)}\n`, {
      mode: 0o600,
    });
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args, options) =>
        binary === "/bin/ps" && args.at(-1) === "4212"
          ? { code: 0, stdout: ` ${CLI} start --attach ${DATABASE_CONTAINER}\n`, stderr: "" }
          : deps.run(binary, args, options),
      sleep: async () => undefined,
    });
    const watch = watchKills({ stubborn: [4212] });
    try {
      // The stack answers at its own origin behind its own processes, and is this app's again.
      await expect(controller.servesAddress(deps.localWebUrl)).resolves.toBe(true);
      expect(controller.managedStackRunning()).toBe(true);

      // SIGINT alone cannot settle the runtime process, so SIGKILL finishes it, and the VM is
      // then stopped through the very runtime the process was running.
      await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
      expect(watch.kills.filter((kill) => kill.pid === 4212).map((kill) => kill.signal)).toEqual([
        "SIGINT",
        "SIGKILL",
      ]);
      expect(
        runs.some(
          (call) =>
            call.binary === CLI &&
            call.args[0] === "stop" &&
            call.args.at(-1) === DATABASE_CONTAINER,
        ),
      ).toBe(true);
    } finally {
      watch.restore();
    }
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]);
    expect(controller.managedStackRunning()).toBe(false);
  });

  it("fails a stop and keeps the pid files while the processes cannot be asked about", async () => {
    // A `ps` that does not answer in time cannot tell our processes from another program's.
    const { deps } = harness();
    await leaveSurvivorPidFiles();
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args, options) =>
        binary === "/bin/ps"
          ? { code: 124, stdout: "", stderr: "" }
          : deps.run(binary, args, options),
      sleep: async () => undefined,
    });
    const watch = watchKills();
    try {
      await expect(controller.stop()).resolves.toMatchObject({ phase: "failed" });
    } finally {
      watch.restore();
    }

    // The stack stays this app's to stop, and the files stay for the stop that can reach them.
    expect(controller.managedStackRunning()).toBe(true);
    await expect(readdir(path.join(stackDir, "run"))).resolves.toHaveLength(SURVIVORS.length);
  });

  it("fails a stop and keeps the pid files while every kill is refused", async () => {
    const { deps } = harness();
    await leaveSurvivorPidFiles();
    const controller = new NativeStackController({
      ...deps,
      sleep: async () => undefined,
    });
    const watch = watchKills({
      refused: SURVIVORS.map(([, pid]) => pid),
    });
    try {
      await expect(controller.stop()).resolves.toMatchObject({ phase: "failed" });
    } finally {
      watch.restore();
    }
    expect(controller.managedStackRunning()).toBe(true);
    await expect(readdir(path.join(stackDir, "run"))).resolves.toHaveLength(SURVIVORS.length);
  });

  it("fails a stop and keeps the pid file while the runtime refuses to stop the database", async () => {
    const runtime = fakeRuntime();
    runtime.database = { running: true, port: 41000, fresh: false };
    const { deps } = harness({}, runtime);
    await leaveSurvivorPidFiles();
    await leaveDatabaseRuntimeRecord(CLI, 4212);
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args, options) =>
        binary === CLI && args[0] === "stop"
          ? { code: 1, stdout: "", stderr: "the database did not stop" }
          : binary === "/bin/ps" && args.at(-1) === "4212"
            ? { code: 0, stdout: ` ${CLI} start --attach ${DATABASE_CONTAINER}\n`, stderr: "" }
            : deps.run(binary, args, options),
      sleep: async () => undefined,
    });
    const watch = watchKills({ stubborn: [4212] });
    try {
      await expect(controller.stop()).resolves.toMatchObject({ phase: "failed" });
    } finally {
      watch.restore();
    }
    expect(controller.managedStackRunning()).toBe(true);
    // The processes that were confirmed gone went with their files; the database's file and
    // the record of its VM stay for the stop that can reach them.
    expect((await readdir(path.join(stackDir, "run"))).sort()).toEqual([
      DATABASE_RUNTIME_FILE,
      "postgres.pid",
    ]);
  });

  it("retries the database VM stop on a second stop after a forced stop failed once", async () => {
    const { deps, byName, runtime } = harness();
    let runtimeStops = 0;
    const stopCalls: string[][] = [];
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args, options) => {
        if (binary === CLI && args[0] === "stop") {
          stopCalls.push(args);
          runtimeStops += 1;
          if (runtimeStops === 1)
            return { code: 1, stdout: "", stderr: "the database did not stop" };
          if (runtime.database) runtime.database.running = false;
          return { code: 0, stdout: "", stderr: "" };
        }
        return deps.run(binary, args, options);
      },
      // SIGINT alone does not settle this attach process; SIGKILL has to finish it.
      spawn: (command, args, options) => {
        const child = deps.spawn!(command, args, options) as unknown as FakeChild;
        if (args.join(" ") === `start --attach ${DATABASE_CONTAINER}`) {
          child.kill = (signal: NodeJS.Signals = "SIGTERM") => {
            child.signals.push(signal);
            if (signal === "SIGKILL") child.exit();
            return true;
          };
        }
        return child as unknown as ChildProcess;
      },
      sleep: async () => undefined,
    });
    expect((await controller.start()).phase).toBe("ready");
    // The identity of the running VM is on record from the moment it started.
    await expect(readFile(path.join(stackDir, "run", DATABASE_RUNTIME_FILE), "utf8")).resolves.toBe(
      JSON.stringify({
        cli: CLI,
        container: DATABASE_CONTAINER,
        pid: byName(DATABASE_CONTAINER)[0]!.pid,
      }),
    );

    await expect(controller.stop()).resolves.toMatchObject({ phase: "failed" });
    // SIGKILL finished the attach process, and the runtime refused the VM stop once: the
    // record stays, and so does the stack as this app's to stop.
    expect(byName(DATABASE_CONTAINER)[0]!.signals).toEqual(["SIGINT", "SIGKILL"]);
    expect(runtimeStops).toBe(1);
    expect(controller.managedStackRunning()).toBe(true);
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([DATABASE_RUNTIME_FILE]);

    // The second stop has no attach process left to signal; the record alone names the VM,
    // and the retry through it is what may call the stack idle.
    await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
    expect(runtimeStops).toBe(2);
    expect(controller.managedStackRunning()).toBe(false);
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]);
    // Both stops asked the same runtime, with the same bounded command.
    expect(stopCalls).toEqual([
      ["stop", "--time", "30", DATABASE_CONTAINER],
      ["stop", "--time", "30", DATABASE_CONTAINER],
    ]);
  });

  it("retries an orphaned database VM stop with the exact recorded CLI on a second stop", async () => {
    // The runtime CLI sits under "Application Support", whose space a CLI parsed out of a
    // `ps` line would cut in half; the record of the start names it verbatim.
    const cli =
      "/Users/test/Library/Application Support/Rakazo/stack/runtime/container-1.6.0/bin/container";
    await mkdir(path.join(stackDir, "run"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(stackDir, "run", "postgres.pid"), "4212\n", { mode: 0o600 });
    await leaveDatabaseRuntimeRecord(cli, 4212);
    const { deps } = harness();
    let runtimeStops = 0;
    const stopBinaries: string[] = [];
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args, options) => {
        if (binary === "/bin/ps" && args.at(-1) === "4212")
          return { code: 0, stdout: ` ${cli} start --attach ${DATABASE_CONTAINER}\n`, stderr: "" };
        if (binary === cli && args[0] === "stop") {
          stopBinaries.push(binary);
          runtimeStops += 1;
          return runtimeStops <= 2
            ? { code: 1, stdout: "", stderr: "the database did not stop" }
            : { code: 0, stdout: "", stderr: "" };
        }
        return deps.run(binary, args, options);
      },
      sleep: async () => undefined,
    });
    const watch = watchKills({ stubborn: [4212] });
    try {
      await expect(controller.stop()).resolves.toMatchObject({ phase: "failed" });
      expect(controller.managedStackRunning()).toBe(true);
      await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
    } finally {
      watch.restore();
    }
    expect(controller.managedStackRunning()).toBe(false);
    // The forced orphan exit tried the VM stop once, the failed stop confirmed once more,
    // and the second stop's retry succeeded, all through the exact recorded CLI path.
    expect(stopBinaries).toEqual([cli, cli, cli]);
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]);
  });

  it("fails a start until a retained database VM record confirms its stop", async () => {
    // A failed stop once left the record of the database VM behind, and its attach process
    // is already gone: no pid file names anything, and only the recorded CLI can stop the VM.
    const oldCli = "/previous/release/bin/container";
    await leaveDatabaseRuntimeRecord(oldCli, 4212);
    const { deps, children, runtime } = harness();
    let oldVmStops = 0;
    let refusesStop = true;
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args, options) => {
        if (binary === oldCli && args[0] === "stop") {
          oldVmStops += 1;
          return refusesStop
            ? { code: 1, stdout: "", stderr: "the database did not stop" }
            : { code: 0, stdout: "", stderr: "" };
        }
        return deps.run(binary, args, options);
      },
      sleep: async () => undefined,
    });

    // The runtime refuses the stop, so the start fails instead of running over the record:
    // no new database was created, and no attach process was ever started.
    const failed = await controller.start();
    expect(failed.phase).toBe("failed");
    expect(failed.message).toBe("Could not stop the local stack. Try again.");
    expect(controller.managedStackRunning()).toBe(true);
    expect(
      JSON.parse(await readFile(path.join(stackDir, "run", DATABASE_RUNTIME_FILE), "utf8")),
    ).toEqual({ cli: oldCli, container: DATABASE_CONTAINER, pid: 4212 });
    expect(children).toEqual([]);
    expect(runtime.database).toBeNull();

    // Once the runtime accepts the stop, the retry stops the old VM through its recorded
    // CLI, once per failed confirmation and once to succeed, and the start reaches it.
    refusesStop = false;
    expect((await controller.start()).phase).toBe("ready");
    expect(oldVmStops).toBe(3);
    await controller.stop();
    expect(controller.managedStackRunning()).toBe(false);
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]);
  });

  it("stops the database through its runtime when its attach process was never signaled", async () => {
    const { deps, byName } = harness();
    let runtimeStops = 0;
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args, options) => {
        if (binary === CLI && args[0] === "stop") {
          runtimeStops += 1;
          return runtimeStops === 1
            ? { code: 1, stdout: "", stderr: "the database did not stop" }
            : { code: 0, stdout: "", stderr: "" };
        }
        return deps.run(binary, args, options);
      },
      spawn: (command, args, options) => {
        const child = deps.spawn!(command, args, options) as unknown as FakeChild;
        if (args.join(" ") === `start --attach ${DATABASE_CONTAINER}`) {
          // The stop signal is refused, and the attach process leaves on its own right after.
          child.kill = (signal: NodeJS.Signals = "SIGTERM") => {
            child.signals.push(signal);
            queueMicrotask(() => child.exit());
            return false;
          };
        }
        return child as unknown as ChildProcess;
      },
      sleep: async () => undefined,
    });
    expect((await controller.start()).phase).toBe("ready");

    await expect(controller.stop()).resolves.toMatchObject({ phase: "failed" });
    // A refused signal proves nothing about a clean-looking exit, so the VM on record was
    // asked to stop through its runtime, and the stack stays this app's to stop.
    expect(byName(DATABASE_CONTAINER)[0]?.signals).toEqual(["SIGINT"]);
    expect(runtimeStops).toBe(1);
    expect(controller.managedStackRunning()).toBe(true);
    await expect(readFile(path.join(stackDir, "run", DATABASE_RUNTIME_FILE), "utf8")).resolves.toBe(
      JSON.stringify({
        cli: CLI,
        container: DATABASE_CONTAINER,
        pid: byName(DATABASE_CONTAINER)[0]!.pid,
      }),
    );

    // The record kept the VM's identity, so the retry reaches it without the dead attach
    // process, and only a confirmed stop calls the stack idle.
    await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
    expect(runtimeStops).toBe(2);
    expect(controller.managedStackRunning()).toBe(false);
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]);
  });

  it("keeps a legacy orphan's VM identity on record for the stop that retries it", async () => {
    // No record of the start exists: the bundled CLI inside this stack's own runtime
    // directory is the only evidence that the orphaned attach process is this stack's.
    const cli = path.join(stackDir, "runtime", "container-1.6.0", "bin", "container");
    await mkdir(path.join(stackDir, "run"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(stackDir, "run", "postgres.pid"), "4212\n", { mode: 0o600 });
    const { deps } = harness();
    let runtimeStops = 0;
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args, options) => {
        if (binary === "/bin/ps" && args.at(-1) === "4212")
          return { code: 0, stdout: ` ${cli} start --attach ${DATABASE_CONTAINER}\n`, stderr: "" };
        if (binary === cli && args[0] === "stop") {
          runtimeStops += 1;
          return runtimeStops <= 2
            ? { code: 1, stdout: "", stderr: "the database did not stop" }
            : { code: 0, stdout: "", stderr: "" };
        }
        return deps.run(binary, args, options);
      },
      sleep: async () => undefined,
    });
    const watch = watchKills({ stubborn: [4212] });
    try {
      await expect(controller.stop()).resolves.toMatchObject({ phase: "failed" });
      expect(watch.kills.filter((kill) => kill.pid === 4212).map((kill) => kill.signal)).toEqual([
        "SIGINT",
        "SIGKILL",
      ]);
      expect(runtimeStops).toBe(2);
      expect(controller.managedStackRunning()).toBe(true);
      // The identity the orphan check proved is on record, so the retry still has the CLI.
      await expect(
        readFile(path.join(stackDir, "run", DATABASE_RUNTIME_FILE), "utf8"),
      ).resolves.toBe(JSON.stringify({ cli, container: DATABASE_CONTAINER, pid: 4212 }));
      await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([
        DATABASE_RUNTIME_FILE,
        "postgres.pid",
      ]);

      // The retry still asks its kill questions about the fake pid, so the watch stays over it.
      await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
    } finally {
      watch.restore();
    }
    expect(runtimeStops).toBe(3);
    expect(controller.managedStackRunning()).toBe(false);
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]);
  });

  it("records a legacy orphan's VM identity before the first stop reaches its process", async () => {
    // No record of the start exists: the CLI bundled inside this stack's own runtime directory
    // is the only evidence that the orphaned attach process is this stack's.
    const cli = path.join(stackDir, "runtime", "container-1.6.0", "bin", "container");
    await mkdir(path.join(stackDir, "run"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(stackDir, "run", "postgres.pid"), "4212\n", { mode: 0o600 });
    const { deps } = harness();
    let runtimeStops = 0;
    const stopBinaries: string[] = [];
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args, options) => {
        if (binary === "/bin/ps" && args.at(-1) === "4212")
          return { code: 0, stdout: ` ${cli} start --attach ${DATABASE_CONTAINER}\n`, stderr: "" };
        if (binary === cli && args[0] === "stop") {
          runtimeStops += 1;
          stopBinaries.push(binary);
          return runtimeStops <= 1
            ? { code: 1, stdout: "", stderr: "the database did not stop" }
            : { code: 0, stdout: "", stderr: "" };
        }
        return deps.run(binary, args, options);
      },
      sleep: async () => undefined,
    });
    // The first stop's SIGINT is refused, so the stop stays open and the pid file remains.
    let watch = watchKills({ refused: [4212] });
    try {
      await expect(controller.stop()).resolves.toMatchObject({ phase: "failed" });
    } finally {
      watch.restore();
    }
    expect(controller.managedStackRunning()).toBe(true);
    // The identity went on record before the stop was tried, so a stop that cannot settle
    // the process has already left the CLI behind for the stop that retries.
    await expect(readFile(path.join(stackDir, "run", DATABASE_RUNTIME_FILE), "utf8")).resolves.toBe(
      JSON.stringify({ cli, container: DATABASE_CONTAINER, pid: 4212 }),
    );
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([
      DATABASE_RUNTIME_FILE,
      "postgres.pid",
    ]);

    // The attach process leaves on its own before the next stop: the pid is gone, and the
    // record alone names the VM, which the retry stops through the recorded CLI.
    watch = watchKills();
    try {
      process.kill(4212, "SIGTERM");
      await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
    } finally {
      watch.restore();
    }
    expect(runtimeStops).toBe(2);
    // Both stops asked the same runtime, with the exact CLI the record named.
    expect(stopBinaries).toEqual([cli, cli]);
    expect(controller.managedStackRunning()).toBe(false);
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]);
  });

  it("stops at most once for a quit, and leaves the rest to the next launch", async () => {
    const { deps, byName } = harness();
    const gate = deferred();
    let slept = 0;
    const controller = new NativeStackController({
      ...deps,
      // The web process takes every signal and stays up anyway, the way a process
      // stuck past its stop does.
      spawn: (command, args, options) => {
        const child = deps.spawn!(command, args, options) as unknown as FakeChild;
        if (args.some((arg) => arg.endsWith("apps/web/dist-server/index.js"))) {
          child.kill = (signal: NodeJS.Signals = "SIGTERM") => {
            child.signals.push(signal);
            return true;
          };
        }
        return child as unknown as ChildProcess;
      },
      // The first grace wait of the stop holds until the test lets it run out.
      sleep: async () => {
        slept += 1;
        if (slept === 1) await gate.promise;
      },
    });
    expect(controller.stopBeforeQuit()).toBeNull();

    expect((await controller.start()).phase).toBe("ready");
    const watch = watchKills({ refused: [byName("apps/web/dist-server/index.js")[0]!.pid!] });
    try {
      const first = controller.stopBeforeQuit();
      expect(first).not.toBeNull();
      // A quit event repeated while the stop is under way joins it instead of restarting it.
      expect(controller.stopBeforeQuit()).toBe(first);
      gate.resolve();
      await first;
      // The web process stayed up past the stop, so the stack is still this app's to stop.
      expect(controller.hasProcesses()).toBe(true);
      await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual(["web.pid"]);
      // The quit finishes instead of starting another stop against the same stuck process.
      expect(controller.stopBeforeQuit()).toBeNull();
    } finally {
      watch.restore();
    }
  });

  it("sends no signal to a database pid another installation now holds", async () => {
    // The stale pid names a process whose command is another installation's attach command:
    // evidence of nothing that is this stack's, so nothing is signaled and no CLI is run.
    const other = "/other/install/container";
    await mkdir(path.join(stackDir, "run"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(stackDir, "run", "postgres.pid"), "4299\n", { mode: 0o600 });
    const { deps, runs } = harness();
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args) => ({
        code: 0,
        stdout:
          binary === "/bin/ps" && args.at(-1) === "4299"
            ? ` ${other} start --attach ${DATABASE_CONTAINER}\n`
            : "",
        stderr: "",
      }),
      sleep: async () => undefined,
    });
    const watch = watchKills();
    try {
      await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
    } finally {
      watch.restore();
    }
    expect(watch.kills.filter((kill) => kill.pid === 4299)).toEqual([]);
    expect(runs.some((call) => call.binary === other)).toBe(false);
    // The stale record alone went, and nothing of another installation's was touched.
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]);
    expect(controller.managedStackRunning()).toBe(false);
  });

  it("signals nothing for a pid whose command names a sibling of the stack directory", async () => {
    // Both commands carry the stack directory as a prefix, but name a directory beside it.
    const sibling = `${stackDir}-other`;
    const siblingCli = path.join(sibling, "runtime", "container-1.6.0", "bin", "container");
    await mkdir(path.join(stackDir, "run"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(stackDir, "run", "web.pid"), "4213\n", { mode: 0o600 });
    await writeFile(path.join(stackDir, "run", "postgres.pid"), "4299\n", { mode: 0o600 });
    const { deps, runs } = harness();
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args) => ({
        code: 0,
        stdout:
          binary === "/bin/ps" && args.at(-1) === "4213"
            ? ` 4213 node ${sibling}/apps/web/dist-server/index.js\n`
            : binary === "/bin/ps" && args.at(-1) === "4299"
              ? ` 4299 ${siblingCli} start --attach ${DATABASE_CONTAINER}\n`
              : "",
        stderr: "",
      }),
      sleep: async () => undefined,
    });
    const watch = watchKills();
    try {
      await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
    } finally {
      watch.restore();
    }
    expect(watch.kills.filter((kill) => kill.pid === 4213 || kill.pid === 4299)).toEqual([]);
    expect(runs.some((call) => call.binary === siblingCli)).toBe(false);
    // The stale pid files of a foreign program went, and nothing beside the stack was touched.
    await expect(readdir(path.join(stackDir, "run"))).resolves.toEqual([]);
    expect(controller.managedStackRunning()).toBe(false);
  });

  it("takes a stack it proved by the challenge for reuse without sending the token", async () => {
    const { deps } = harness();
    const onReuseConfirmed = vi.fn();
    const controller = new NativeStackController({ ...deps, onReuseConfirmed });
    await controller.start();
    const token = "cd".repeat(32);
    const probed = vi.fn(deps.probe);
    deps.probe = probed;
    deps.proveIdentity = ({ url, challenge }) => {
      const proof = stackIdentityProof(token, {
        challenge,
        imageTag: "v1.0.0",
        host: new URL(url).host,
      });
      return Promise.resolve(proof === null ? [] : [{ proof, imageTag: "v1.0.0" }]);
    };
    const watch = watchKills();
    try {
      await expect(controller.matchesDesiredStack()).resolves.toBe(true);
    } finally {
      watch.restore();
      await controller.stop();
    }
    expect(probed).not.toHaveBeenCalled();
    expect(onReuseConfirmed).toHaveBeenCalledOnce();
  });

  it("takes no stack from a proof for another image, and sends no token for it", async () => {
    const { deps } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const token = "cd".repeat(32);
    const order: string[] = [];
    deps.probe = async (url) => {
      order.push(`probe ${url}`);
      return "v1.0.0";
    };
    deps.proveIdentity = ({ url, challenge }) => {
      order.push(`challenge ${url}`);
      const proof = stackIdentityProof(token, {
        challenge,
        imageTag: "v0.9.9",
        host: new URL(url).host,
      });
      return Promise.resolve(proof === null ? [] : [{ proof, imageTag: "v0.9.9" }]);
    };
    const watch = watchKills();
    try {
      await expect(controller.matchesDesiredStack()).resolves.toBe(false);
    } finally {
      watch.restore();
      await controller.stop();
    }
    // The challenge came first, and its proof for another image decided the question: the
    // token never reached the listener.
    expect(order).toEqual([`challenge ${deps.localWebUrl}`]);
  });

  it("sends no token when a stop finished while the challenge was still pending", async () => {
    const { deps } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const probed = vi.fn(deps.probe);
    deps.probe = probed;
    // The challenge stays pending until the test lets it answer without a proof.
    const challenge = deferred<{ proof: string | null; imageTag: string | null }[]>();
    deps.proveIdentity = () => challenge.promise;
    const asked = controller.matchesDesiredStack();
    // While the question hangs, a stop runs to completion and takes the stack down.
    await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
    expect(await readdir(path.join(stackDir, "run"))).toEqual([]);
    challenge.resolve([{ proof: null, imageTag: deps.imageTag }]);
    await expect(asked).resolves.toBe(false);
    // The stack the question would have addressed is gone, so the token went nowhere.
    expect(probed).not.toHaveBeenCalled();
    expect(controller.managedStackRunning()).toBe(false);
  });

  it("brings up the database, migrations and the three services on loopback", async () => {
    const { deps, runs, byName } = harness({
      hostComputer: { url: "http://127.0.0.1:47000", token: "host-token" },
    });
    const controller = new NativeStackController(deps);
    const state = await controller.start();
    expect(state.phase).toBe("ready");
    await expect(controller.matchesDesiredStack()).resolves.toBe(true);

    const pull = runs.find(
      (call) => call.args.at(-1) === POSTGRES_IMAGE && call.args[1] === "pull",
    );
    expect(pull?.args).toContain("linux/arm64");
    const create = runs.find((call) => call.args[0] === "create");
    expect(create?.args).toEqual(
      expect.arrayContaining([
        "--platform",
        "linux/arm64",
        "--network",
        DATABASE_CONTAINER,
        `${DATABASE_CONTAINER}:/var/lib/postgresql/data`,
        "PGDATA=/var/lib/postgresql/data/pgdata",
        "POSTGRES_USER=rakazo",
        "127.0.0.1:40000:5432",
      ]),
    );
    // The password reaches the VM through the CLI's environment, never its arguments.
    expect(create?.args.some((arg) => arg.includes("cdcd"))).toBe(false);
    expect(create?.env.POSTGRES_PASSWORD).toBe("cd".repeat(16));
    expect(byName(DATABASE_CONTAINER)[0]?.args).toEqual(["start", "--attach", DATABASE_CONTAINER]);
    const migrate = runs.find((call) => call.args[0]?.endsWith("migrate-database.js"));
    // Migrations wait for the real server, not the one that initializes a new volume.
    expect(migrate?.listening).toBe(true);
    expect(migrate?.env.DATABASE_MIGRATION_URL).toBe(
      `postgres://rakazo:${"cd".repeat(16)}@127.0.0.1:40000/rakazo`,
    );
    expect(migrate?.env.DATABASE_URL).toMatch(/^postgres:\/\/rakazo_app:/);
    expect(migrate?.env.RAKAZO_ENV_FILE).toBe("none");

    const [api] = byName("apps/api/dist/index.js");
    expect(api?.env).toMatchObject({
      ELECTRON_RUN_AS_NODE: "1",
      API_HOST: "127.0.0.1",
      API_PORT: "40001",
      SANDBOX_PROVIDER: "local-vm",
      LOCAL_VM_CLI: CLI,
      LOCAL_VM_COMPUTER_IMAGE: "ghcr.io/elie222/rakazo/computer:v1.0.0",
      OPENROUTER_API_KEY: "sk-or-test",
      WEB_ORIGIN: "http://127.0.0.1:5173",
      SANDBOX_HOST_URL: "http://127.0.0.1:47000",
      SANDBOX_HOST_TOKEN: "host-token",
    });
    // The owner login and the person's shell secrets never reach the app.
    expect(api?.env.POSTGRES_PASSWORD).toBeUndefined();
    expect(api?.env.SANDBOX_SUPERVISOR_TOKEN).toBeUndefined();
    expect(api?.env.OPENAI_API_KEY).toBeUndefined();
    const [web] = byName("apps/web/dist-server/index.js");
    expect(web?.env).toMatchObject({
      WEB_PORT: "5173",
      API_PROXY_TARGET: "http://127.0.0.1:40001",
    });
    expect(web?.env.BETTER_AUTH_SECRET).toBeUndefined();
    expect(runs.at(-1)?.args).toEqual([
      "image",
      "pull",
      "--progress",
      "plain",
      "ghcr.io/elie222/rakazo/computer:v1.0.0",
    ]);

    // Running services keep the menu's off-switch available after a server switch.
    expect(controller.managedStackRunning()).toBe(true);
    await controller.stop();
    expect(controller.hasProcesses()).toBe(false);
    expect(controller.managedStackRunning()).toBe(false);
    // The runtime CLI passes SIGINT on, so Postgres shuts down fast and cleanly.
    expect(byName(DATABASE_CONTAINER)[0]?.signals).toEqual(["SIGINT"]);
  });

  it("keeps its database and ports across restarts while they stay free", async () => {
    const first = harness();
    const controller = new NativeStackController(first.deps);
    await controller.start();
    await controller.stop();
    expect(first.runtime.database?.running).toBe(false);
    const ports = JSON.parse(await readFile(path.join(stackDir, NATIVE_PORTS_FILE), "utf8"));
    expect(ports).toEqual({ postgres: 40000, api: 40001, database: "theirs" });

    const second = harness({ portFree: async (port) => port !== 5173 }, first.runtime);
    const again = new NativeStackController(second.deps);
    await again.start();
    expect(JSON.parse(await readFile(path.join(stackDir, NATIVE_PORTS_FILE), "utf8"))).toEqual(
      ports,
    );
    // The web port was taken, so the web URL moved, past the database and API ports, and was saved.
    expect(again.webUrl()).toBe("http://127.0.0.1:40002");
    expect(await readFile(path.join(stackDir, STACK_WEB_URL_FILE), "utf8")).toBe(again.webUrl());
    expect(second.commands()).not.toContain("create --name");
    expect(
      second.runs.some((call) => call.args[1] === "pull" && call.args.at(-1) === POSTGRES_IMAGE),
    ).toBe(false);
    await again.stop();
  });

  it("keeps the running runtime copy when it reports its path resolved", async () => {
    const runtimeDir = path.join(stackDir, "runtime");
    await mkdir(path.join(runtimeDir, "container-1.6.0", "bin"), { recursive: true });
    await mkdir(path.join(runtimeDir, "server-0.9.0"), { recursive: true });
    // macOS reports `/private/var/…` for a stack under `/var/…`.
    const cli = path.join(await realpath(runtimeDir), "container-1.6.0", "bin", "container");
    const { deps } = harness();
    const controller = new NativeStackController({
      ...deps,
      installers: { ...deps.installers, containerRuntime: async () => ({ cli, ours: true }) },
    });
    expect((await controller.start()).phase).toBe("ready");
    expect(existsSync(path.join(runtimeDir, "container-1.6.0"))).toBe(true);
    expect(existsSync(path.join(runtimeDir, "server-0.9.0"))).toBe(false);
    await controller.stop();
  });

  it("fetches a downloaded update's server bundle once ready and keeps it through pruning", async () => {
    const release = "https://github.com/o/r/releases/download";
    const next = { url: `${release}/v1.1.0/b.tar.xz`, sha256: "b".repeat(64), size: 9 };
    const { deps } = harness();
    const installed: string[] = [];
    const controller = new NativeStackController({
      ...deps,
      serverBundle: {
        version: "1.0.0",
        download: { url: `${release}/v1.0.0/a.tar.xz`, sha256: "a".repeat(64), size: 9 },
      },
      fetch: async (url) =>
        new Response(
          url === `${release}/v1.1.0/server-bundle.json`
            ? JSON.stringify({ ...next, version: "1.1.0" })
            : "{}",
        ),
      installers: {
        ...deps.installers,
        server: async (runtimeDeps, bundle) => {
          installed.push(bundle.download?.url ?? "");
          return deps.installers!.server!(runtimeDeps, bundle);
        },
      },
    });
    controller.prefetchServerBundle("1.1.0");
    await controller.start();
    await vi.waitFor(() => expect(installed).toEqual([`${release}/v1.0.0/a.tar.xz`, next.url]));

    const prefetched = path.join(stackDir, "runtime", "server-1.1.0");
    await mkdir(prefetched);
    await controller.stop();
    await controller.start();
    expect(existsSync(prefetched)).toBe(true);
    await controller.stop();
  });

  it("fetches a newer update's server bundle once the older prefetch finishes", async () => {
    const release = "https://github.com/o/r/releases/download";
    const { deps } = harness();
    const first = deferred();
    const installed: string[] = [];
    const controller = new NativeStackController({
      ...deps,
      serverBundle: {
        version: "1.0.0",
        download: { url: `${release}/v1.0.0/a.tar.xz`, sha256: "a".repeat(64), size: 9 },
      },
      fetch: async (url) => {
        const version = /\/v([\d.]+)\/server-bundle\.json$/.exec(url)?.[1];
        const download = {
          url: `${release}/v${version}/b.tar.xz`,
          sha256: "b".repeat(64),
          size: 9,
        };
        return new Response(version ? JSON.stringify({ ...download, version }) : "{}");
      },
      installers: {
        ...deps.installers,
        server: async (runtimeDeps, bundle) => {
          installed.push(bundle.version);
          if (bundle.version === "1.1.0") await first.promise;
          return deps.installers!.server!(runtimeDeps, bundle);
        },
      },
    });
    await controller.start();
    controller.prefetchServerBundle("1.1.0");
    await vi.waitFor(() => expect(installed).toContain("1.1.0"));
    controller.prefetchServerBundle("1.2.0");
    first.resolve();
    await vi.waitFor(() => expect(installed).toEqual(["1.0.0", "1.1.0", "1.2.0"]));
    await controller.stop();
  });

  it("stops a database VM a crashed launch left running before attaching to it", async () => {
    const runtime = fakeRuntime();
    runtime.image = true;
    runtime.database = { running: true, port: 41000, fresh: false };
    const { deps, commands } = harness({}, runtime);
    const controller = new NativeStackController(deps);
    expect((await controller.start()).phase).toBe("ready");
    expect(commands()).toContain("stop --time");
    expect(commands()).not.toContain("create --name");
    expect(
      JSON.parse(await readFile(path.join(stackDir, NATIVE_PORTS_FILE), "utf8")).postgres,
    ).toBe(41000);
    await controller.stop();
  });

  it("recreates the database VM on a new port when its port is taken, keeping the volume", async () => {
    const runtime = fakeRuntime();
    runtime.image = true;
    runtime.database = { running: false, port: 41000, fresh: false };
    const { deps, runs, commands } = harness({ portFree: async (port) => port !== 41000 }, runtime);
    const controller = new NativeStackController(deps);
    expect((await controller.start()).phase).toBe("ready");
    expect(commands().filter((command) => /^(rm|create|volume)/.test(command))).toEqual([
      `rm ${DATABASE_CONTAINER}`,
      "volume create",
      "create --name",
    ]);
    expect(runs.find((call) => call.args[0] === "create")?.args).toContain("127.0.0.1:40000:5432");
    expect(
      runs.find((call) => call.args[0]?.endsWith("migrate-database.js"))?.env.DATABASE_URL,
    ).toMatch(/@127\.0\.0\.1:40000\//);
    await controller.stop();
  });

  it("restarts the database VM like any service when it stops on its own", async () => {
    const { deps, byName } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    byName(DATABASE_CONTAINER)[0]!.exit();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(byName(DATABASE_CONTAINER)).toHaveLength(2);
    expect(controller.state().phase).toBe("ready");
    vi.useRealTimers();
    await controller.stop();
  });

  it.each([
    ["before", "create"],
    ["after", "start"],
  ])("records the database's runtime before creating it (cut short %s create)", async (_, step) => {
    const first = harness();
    const cutShort = new NativeStackController({
      ...first.deps,
      run: async (binary, args, options) =>
        args[0] === step && args[1] !== "--attach"
          ? { code: 1, stdout: "", stderr: "interrupted" }
          : first.deps.run(binary, args, options),
      spawn: (command, args, options) => {
        if (step === "start") throw new Error("launch cut short");
        return first.deps.spawn!(command, args, options);
      },
    });
    expect((await cutShort.start()).phase).toBe("failed");
    expect(
      JSON.parse(await readFile(path.join(stackDir, NATIVE_PORTS_FILE), "utf8")).database,
    ).toBe("theirs");

    // The next launch finds a different runtime, which has no database: it must not make one.
    const other = harness({}, fakeRuntime());
    const controller = new NativeStackController({
      ...other.deps,
      installers: {
        ...other.deps.installers,
        containerRuntime: async () => ({ cli: CLI, ours: true }),
      },
    });
    const state = await controller.start();
    expect(state.message).toBe(
      "Your Rakazo data is in a different computer runtime. Quit the one running, then retry.",
    );
    expect(other.commands().filter((command) => /create/.test(command))).toEqual([]);

    // Back on the runtime that holds it, the start finishes what was cut short.
    const again = harness({}, first.runtime);
    const resumed = new NativeStackController(again.deps);
    expect((await resumed.start()).phase).toBe("ready");
    await resumed.stop();
  });

  it("refuses to start an empty database when its data is in the other runtime", async () => {
    await mkdir(stackDir, { recursive: true });
    await writeFile(
      path.join(stackDir, NATIVE_PORTS_FILE),
      JSON.stringify({ postgres: 41000, database: "ours" }),
    );
    const resolved: (boolean | undefined)[] = [];
    const { deps, commands } = harness();
    const controller = new NativeStackController({
      ...deps,
      installers: {
        ...deps.installers,
        containerRuntime: async (input) => {
          resolved.push(input.keepOurs);
          return { cli: CLI, ours: false };
        },
      },
    });
    const state = await controller.start();
    expect(resolved).toEqual([true]);
    expect(state.phase).toBe("failed");
    expect(state.message).toBe(
      "Your Rakazo data is in a different computer runtime. Quit the one running, then retry.",
    );
    expect(commands()).not.toContain("create --name");
  });

  it("keeps the database owner apart from the runtime login, whatever the .env names", async () => {
    await mkdir(stackDir, { recursive: true });
    await writeFile(
      path.join(stackDir, ".env"),
      `${TEMPLATE.replace("POSTGRES_USER=rakazo", "POSTGRES_USER=rakazo_app")}DATABASE_MIGRATION_URL=postgres://owner:secret@db/rakazo\n`,
    );
    const targets: string[] = [];
    const { deps, runs, byName } = harness({
      importFromDocker: async (target) => {
        targets.push(target.user);
      },
    });
    const controller = new NativeStackController(deps);
    expect((await controller.start()).phase).toBe("ready");
    expect(runs.find((call) => call.args[0] === "create")?.args).toContain("POSTGRES_USER=rakazo");
    expect(targets).toEqual(["rakazo"]);
    const migrate = runs.find((call) => call.args[0]?.endsWith("migrate-database.js"));
    expect(migrate?.env.DATABASE_MIGRATION_URL).toMatch(/^postgres:\/\/rakazo:/);
    for (const name of ["apps/api/dist/index.js", "apps/worker/dist/index.js"]) {
      expect(byName(name)[0]?.env.DATABASE_MIGRATION_URL).toBeUndefined();
    }
    await controller.stop();
  });

  it("cancels the other downloads when one fails, and waits for them", async () => {
    const order: string[] = [];
    const waitForAbort = (name: string) => (deps: { signal: AbortSignal }) =>
      new Promise<never>((_, reject) =>
        deps.signal.addEventListener("abort", () =>
          setImmediate(() => {
            order.push(`${name} stopped`);
            reject(new Error("aborted"));
          }),
        ),
      );
    const { deps } = harness();
    const controller = new NativeStackController({
      ...deps,
      installers: {
        server: async () => {
          throw new DownloadError("the server bundle does not match its pinned checksum");
        },
        containerRuntime: waitForAbort("runtime"),
      },
    });
    const state = await controller.start();
    order.push("start failed");
    expect(state.message).toBe(
      "Downloading Rakazo failed. Check the internet connection, then retry.",
    );
    expect(order).toEqual(["runtime stopped", "start failed"]);
  });

  it("never gives the web the port just chosen for the API", async () => {
    const { deps, byName } = harness({ localWebUrl: "http://127.0.0.1:40001" });
    const controller = new NativeStackController(deps);
    await controller.start();
    expect(byName("apps/api/dist/index.js")[0]?.env.API_PORT).toBe("40001");
    expect(controller.webUrl()).toBe("http://127.0.0.1:40002");
    expect(await readFile(path.join(stackDir, STACK_WEB_URL_FILE), "utf8")).toBe(
      controller.webUrl(),
    );
    expect(byName("apps/api/dist/index.js")[0]?.env.WEB_ORIGIN).toBe(controller.webUrl());
    await controller.stop();
  });

  it("fails the start when a service cannot be spawned, and still stops", async () => {
    const base = harness({
      fetch: async () => new Response("", { status: 503 }),
      healthTimeoutMs: 1_000,
    });
    const controller = new NativeStackController({
      ...base.deps,
      spawn: (command, args, options) => {
        const child = base.deps.spawn!(command, args, options) as unknown as FakeChild;
        if (!args.some((arg) => arg.endsWith("apps/api/dist/index.js")))
          return child as unknown as ChildProcess;
        const failed = new FakeChild(undefined, args, options.env);
        failed.failToSpawn();
        return failed as unknown as ChildProcess;
      },
    });
    const state = await controller.start();
    expect(state.phase).toBe("failed");
    expect(state.output).toContain("spawn ENOENT");
    expect(state.output).toContain("api exited");
    expect(controller.hasProcesses()).toBe(false);
    await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
  });

  it("keeps the stop item while every service waits to restart", async () => {
    const { deps, children } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    for (const child of children) child.exit();
    await vi.advanceTimersByTimeAsync(0);
    // Nothing runs during the backoff, but the stack is still up and will come back.
    expect(controller.hasProcesses()).toBe(false);
    expect(controller.managedStackRunning()).toBe(true);
    vi.useRealTimers();
    await controller.stop();
    expect(controller.managedStackRunning()).toBe(false);
  });

  it("restarts a crashed service with growing delays once the stack is up", async () => {
    const { deps, byName } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    byName("apps/worker/dist/index.js")[0]!.exit();
    await vi.advanceTimersByTimeAsync(999);
    expect(byName("apps/worker/dist/index.js")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(byName("apps/worker/dist/index.js")).toHaveLength(2);
    byName("apps/worker/dist/index.js")[1]!.exit();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(byName("apps/worker/dist/index.js")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(byName("apps/worker/dist/index.js")).toHaveLength(3);
    expect(controller.state().phase).toBe("ready");
    vi.useRealTimers();
    await controller.stop();
  });

  it("fails the start, not restarts, when a service dies before it is ready", async () => {
    const { deps, byName } = harness({
      fetch: async () => {
        byName("apps/api/dist/index.js")[0]?.exit();
        return new Response("", { status: 503 });
      },
    });
    const controller = new NativeStackController(deps);
    const state = await controller.start();
    expect(state.phase).toBe("failed");
    expect(state.message).toBe(
      "Rakazo services did not start. Check the output below, then retry.",
    );
    expect(controller.hasProcesses()).toBe(false);
  });

  it("fails the start when every service exits while the final health probe resolves", async () => {
    const { deps, children } = harness({
      probe: () =>
        new Promise((resolve) => {
          for (const child of children) child.exit();
          setImmediate(() => resolve("v1.0.0"));
        }),
    });
    const controller = new NativeStackController(deps);
    const state = await controller.start();
    expect(state.phase).toBe("failed");
    expect(state.message).toBe(
      "Rakazo services did not start. Check the output below, then retry.",
    );
    expect(state.output).toContain("postgres exited");
    expect(controller.hasProcesses()).toBe(false);
    await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
  });

  it("reports an early Postgres exit without an unhandled rejection", async () => {
    const base = harness();
    // Postgres leaves while the start's record of it is still being written, so the
    // readiness question is rejected with no listener attached yet.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const controller = new NativeStackController({
      ...base.deps,
      spawn: (command, args, options) => {
        const child = base.deps.spawn!(command, args, options) as unknown as FakeChild;
        if (args.join(" ") === `start --attach ${DATABASE_CONTAINER}`)
          queueMicrotask(() => child.exit());
        return child as unknown as ChildProcess;
      },
    });
    try {
      const state = await controller.start();
      expect(state.phase).toBe("failed");
      expect(state.output).toContain("postgres exited while starting");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    await expect(controller.stop()).resolves.toMatchObject({ phase: "idle" });
  });

  it("reports a failed or tampered download without starting anything", async () => {
    const { deps, children } = harness();
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args, options) =>
        args[1] === "pull" && args.at(-1) === POSTGRES_IMAGE
          ? { code: 1, stdout: "", stderr: "" }
          : deps.run(binary, args, options),
    });
    const state = await controller.start();
    expect(state.phase).toBe("failed");
    expect(state.message).toBe(
      "Downloading Rakazo failed. Check the internet connection, then retry.",
    );
    expect(state.output).toContain("Pulling the database image exited with code 1");
    expect(children).toEqual([]);
  });

  it("migrates only once Postgres answers on the published port", async () => {
    const order: string[] = [];
    let refusals = 2;
    const { deps } = harness({
      databaseAnswers: async (port) => {
        order.push(`ask ${port}`);
        if (refusals-- > 0) throw new Error("read ECONNRESET");
      },
    });
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args, options) => {
        if (args[0]?.endsWith("migrate-database.js")) order.push("migrate");
        return deps.run(binary, args, options);
      },
    });
    expect((await controller.start()).phase).toBe("ready");
    expect(order).toEqual(["ask 40000", "ask 40000", "ask 40000", "migrate"]);
    await controller.stop();
  });

  it("fails without migrating when Postgres never answers on the published port", async () => {
    const { deps, runs } = harness({
      databaseAnswers: async () => {
        throw new Error("read ECONNRESET");
      },
    });
    const state = await new NativeStackController(deps).start();
    expect(state.phase).toBe("failed");
    expect(state.message).toBe(
      "Rakazo services did not start. Check the output below, then retry.",
    );
    expect(state.output).toContain("Postgres did not answer on 127.0.0.1:40000: read ECONNRESET");
    expect(runs.some((call) => call.args[0]?.endsWith("migrate-database.js"))).toBe(false);
  });

  it("imports a Docker stack once, into an emptied database, before migrating", async () => {
    const order: string[] = [];
    const { deps, runs } = harness({
      importFromDocker: async (target) => {
        order.push(`import ${target.cli} ${target.container} ${target.user} ${target.database}`);
      },
    });
    const controller = new NativeStackController({
      ...deps,
      run: async (binary, args, options) => {
        if (args.includes("psql")) order.push(`psql ${options.input?.trim()}`);
        if (args[0]?.endsWith("migrate-database.js")) order.push("migrate");
        return deps.run(binary, args, options);
      },
    });
    expect((await controller.start()).phase).toBe("ready");
    expect(order).toEqual([
      "psql DROP DATABASE IF EXISTS rakazo WITH (FORCE);\nCREATE DATABASE rakazo;",
      `import ${CLI} ${DATABASE_CONTAINER} rakazo rakazo`,
      "migrate",
    ]);
    expect(runs.find((call) => call.args.includes("psql"))?.args).not.toContain("-h");
    await controller.stop();
    await controller.start();
    expect(order.filter((entry) => entry.startsWith("import"))).toHaveLength(1);
    await controller.stop();
  });

  it("reruns a move that was cut short, or failed, until it completes", async () => {
    // A launch that quit mid-move left copied files, but no import marker.
    await mkdir(path.join(stackDir, "data"), { recursive: true });
    await writeFile(path.join(stackDir, "data", "partial"), "");
    const runtime = fakeRuntime();
    let fail = true;
    const imported: string[] = [];
    const importFromDocker = async (target: { dataDir: string }) => {
      expect(existsSync(path.join(target.dataDir, "partial"))).toBe(false);
      imported.push(target.dataDir);
      if (fail) throw new Error("pg_restore exited with code 1");
    };
    const first = new NativeStackController(harness({ importFromDocker }, runtime).deps);
    const failed = await first.start();
    expect(failed.phase).toBe("failed");
    expect(failed.message).toBe(
      "Could not move your data from Docker. Check the output below, then retry.",
    );
    expect(first.hasProcesses()).toBe(false);

    fail = false;
    const retry = harness({ importFromDocker }, runtime);
    const second = new NativeStackController(retry.deps);
    expect((await second.start()).phase).toBe("ready");
    expect(retry.runs.some((call) => call.input?.includes("DROP DATABASE"))).toBe(true);
    await second.stop();

    const third = new NativeStackController(harness({ importFromDocker }, runtime).deps);
    await third.start();
    expect(imported).toHaveLength(2);
    await third.stop();
  });
});

describe("postgresAnswers", () => {
  async function listen(onSocket: (socket: Socket) => void) {
    const server = createServer(onSocket);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, port: (server.address() as AddressInfo).port };
  }

  it("resolves when the server answers the SSL request", async () => {
    const received: Buffer[] = [];
    const { server, port } = await listen((socket) =>
      socket.once("data", (data) => {
        received.push(data);
        socket.end("N");
      }),
    );
    await expect(postgresAnswers(port, new AbortController().signal)).resolves.toBeUndefined();
    expect(received[0]?.readInt32BE(0)).toBe(8);
    expect(received[0]?.readInt32BE(4)).toBe(80877103);
    server.close();
  });

  it("rejects when the port accepts and then resets", async () => {
    const { server, port } = await listen((socket) => socket.resetAndDestroy());
    await expect(postgresAnswers(port, new AbortController().signal)).rejects.toThrow();
    server.close();
  });
});
