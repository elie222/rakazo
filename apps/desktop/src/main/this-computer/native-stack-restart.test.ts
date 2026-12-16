import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunDocker } from "./docker-cli.js";
import { STACK_ENV_TEMPLATE } from "./local-stack.js";
import { CONTAINER_RUNTIME_VERSION, resolveContainerRuntime } from "./mac-runtime.js";
import type { NativeStackDeps } from "./native-stack.js";
import { DATABASE_CONTAINER, NativeStackController, POSTGRES_IMAGE } from "./native-stack.js";
import type { SpawnProcess } from "./native-stack-processes.js";

const TEMPLATE = `POSTGRES_USER=rakazo
POSTGRES_PASSWORD=
POSTGRES_DB=rakazo
POSTGRES_APP_PASSWORD=
BETTER_AUTH_SECRET=
ENCRYPTION_KEY=
SCREEN_PROXY_SECRET=
SANDBOX_SUPERVISOR_TOKEN=
SANDBOX_PROVIDER=docker
`;

class FakeChild extends EventEmitter {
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
}

let stackDir: string;
let resourceDir: string;
beforeEach(async () => {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), "rakazo-native-restart-")));
  stackDir = path.join(root, "stack");
  resourceDir = path.join(root, "resources");
  await mkdir(path.join(stackDir, "runtime", `container-${CONTAINER_RUNTIME_VERSION}`, "bin"), {
    recursive: true,
  });
  await mkdir(resourceDir, { recursive: true });
  await writeFile(path.join(resourceDir, STACK_ENV_TEMPLATE), TEMPLATE);
});
afterEach(async () => {
  await rm(path.dirname(stackDir), { recursive: true, force: true });
});

interface FakeContainer {
  id: string;
  state: string;
  labels?: Record<string, string>;
}

function harness() {
  const ownInstallRoot = path.join(stackDir, "runtime", `container-${CONTAINER_RUNTIME_VERSION}`);
  const ownCli = path.join(ownInstallRoot, "bin", "container");
  const realOwnCli = path.join(realpathSync(ownInstallRoot), "bin", "container");
  const vmDir = path.join(stackDir, "vm");
  const children: FakeChild[] = [];
  let nextPid = 1000;
  let nextPort = 40000;
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const fail = (code = 1, stderr = "failed") => ({ code, stdout: "", stderr });
  const paused = (gate: Promise<void> | undefined, signal?: AbortSignal) => {
    if (gate === undefined) return Promise.resolve(true);
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const abort = () => resolve(false);
      signal?.addEventListener("abort", abort, { once: true });
      void gate.then(() => {
        signal?.removeEventListener("abort", abort);
        resolve(true);
      });
    });
  };
  const runtime = {
    running: false,
    installRoot: ownInstallRoot,
    appRoot: vmDir,
    statusOutput: undefined as string | undefined,
    image: false,
    database: null as { running: boolean; port: number; fresh: boolean } | null,
    databaseLabels: {} as Record<string, string>,
    listening: false,
    containers: [] as FakeContainer[],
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
  const runtimeCli = (binary: string) =>
    binary === ownCli ||
    binary === realOwnCli ||
    binary === path.join(runtime.installRoot, "bin", "container") ||
    binary === "/usr/local/bin/container";
  const exists = (file: string) =>
    file === ownCli ||
    file === realOwnCli ||
    file === path.join(runtime.installRoot, "bin", "container") ||
    file === path.join(vmDir, "kernels", "default.kernel-arm64");
  const run: RunDocker = async (binary, args, options) => {
    if (binary === "/bin/launchctl") {
      runtime.calls.push({ binary, args, databaseRunning: runtime.database?.running });
      return runtime.running
        ? ok(`\tenvironment = {\n\t\tCONTAINER_INSTALL_ROOT => ${runtime.installRoot}\n\t}`)
        : fail(113);
    }
    if (binary === "/bin/ps") return fail(1);
    if (!runtimeCli(binary)) return ok();
    runtime.calls.push({ binary, args, databaseRunning: runtime.database?.running });
    if (options.signal?.aborted) return fail(130);
    const command = args.join(" ");
    if (command === "system status --format json") {
      if (runtime.statusOutput !== undefined) return ok(runtime.statusOutput);
      return ok(
        JSON.stringify({
          status: runtime.running ? "running" : "stopped",
          server: { version: "1.7.1" },
          paths: { installRoot: runtime.installRoot, appRoot: runtime.appRoot },
        }),
      );
    }
    if (args[0] === "system" && args[1] === "start") {
      if (!(await paused(runtime.startGate, options.signal))) return fail(130);
      runtime.running = true;
      return ok();
    }
    if (args[0] === "system" && args[1] === "stop") {
      if (!(await paused(runtime.stopGate, options.signal))) return fail(130);
      if (runtime.failSystemStop) return fail(1, "stop failed");
      runtime.running = false;
      return ok();
    }
    if (args[0] === "system" && args[1] === "kernel") return ok();
    if (command === `inspect ${DATABASE_CONTAINER}`) {
      if (!runtime.database) return fail(1, `Error: container not found: ${DATABASE_CONTAINER}`);
      return ok(
        JSON.stringify([
          {
            configuration: {
              publishedPorts: [{ containerPort: 5432, hostPort: runtime.database.port }],
            },
            status: { state: runtime.database.running ? "running" : "stopped" },
          },
        ]),
      );
    }
    if (args[0] === "ls") {
      const records = [
        ...(runtime.database
          ? [
              {
                configuration: { id: DATABASE_CONTAINER, labels: runtime.databaseLabels },
                status: { state: runtime.database.running ? "running" : "stopped" },
              },
            ]
          : []),
        ...runtime.containers.map((container) => ({
          configuration: { id: container.id, labels: container.labels ?? {} },
          status: { state: container.state },
        })),
      ];
      return ok(JSON.stringify(records));
    }
    if (command === `image inspect ${POSTGRES_IMAGE}`)
      return runtime.image ? ok() : fail(1, "not found");
    if (args[0] === "image" && args[1] === "pull") {
      if (args.at(-1) === POSTGRES_IMAGE) runtime.image = true;
      return ok();
    }
    if (args[0] === "create") {
      const publish = args[args.indexOf("--publish") + 1] ?? "";
      runtime.database = { running: false, port: Number(publish.split(":")[1]), fresh: true };
      return ok();
    }
    if (args[0] === "rm") {
      if (args.at(-1) === DATABASE_CONTAINER) runtime.database = null;
      return ok();
    }
    if (args[0] === "stop" && runtime.database) runtime.database.running = false;
    return ok();
  };
  const spawn: SpawnProcess = (_command, args, options) => {
    const child = new FakeChild(nextPid++, args, options.env);
    children.push(child);
    if (args.join(" ") === `start --attach ${DATABASE_CONTAINER}`) {
      if (runtime.database) runtime.database.running = true;
      child.once("exit", () => {
        if (runtime.database) runtime.database.running = false;
        runtime.listening = false;
        runtime.onDatabaseStop?.();
      });
      setImmediate(() => {
        if (runtime.database?.fresh)
          child.stdout.write("LOG:  database system is ready to accept connections\n");
        setImmediate(() => {
          if (runtime.database) runtime.database.fresh = false;
          runtime.listening = true;
          child.stdout.write('LOG:  listening on IPv4 address "0.0.0.0", port 5432\n');
          child.stdout.write("LOG:  database system is ready to accept connections\n");
        });
      });
    }
    return child as unknown as ChildProcess;
  };
  const deps: NativeStackDeps = {
    stackDir,
    resourceDir,
    localWebUrl: "http://127.0.0.1:5173",
    imageTag: "v1.0.0",
    serverBundle: { version: "1.0.0", file: "/bundle.tar.xz" },
    nodeBinary: "/Applications/Rakazo.app/Contents/MacOS/Rakazo",
    env: { HOME: "/Users/someone" },
    uid: 501,
    run,
    fetch: async () => new Response("{}", { status: runtime.fetchFails ? 503 : 200 }),
    exists,
    probe: async () => (runtime.probeFails ? null : "v1.0.0"),
    randomHex: (bytes) => "cd".repeat(bytes),
    spawn,
    sleep: async () => undefined,
    databaseAnswers: async () => undefined,
    portFree: async () => true,
    allocatePort: async () => nextPort++,
    healthTimeoutMs: 25,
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
      containerRuntime: (input) => resolveContainerRuntime(input, async () => ownCli),
    },
  };
  return { deps, runtime, ownInstallRoot, ownCli, children };
}

const system = <T extends { args: string[] }>(runtime: { calls: T[] }, verb: string): T[] =>
  runtime.calls.filter((call) => call.args[0] === "system" && call.args[1] === verb);

describe("NativeStackController.restartLocalRuntime", () => {
  async function stopFailureDuringRestart(options: { restoreFails?: boolean } = {}) {
    const { deps, runtime, children } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const previous = [...children];
    const api = previous.find((child) => child.args.at(-1)?.endsWith("/apps/api/dist/index.js"));
    const worker = previous.find((child) =>
      child.args.at(-1)?.endsWith("/apps/worker/dist/index.js"),
    );
    const postgres = previous.find((child) => child.args.at(-1) === DATABASE_CONTAINER);
    if (!api || !worker || !postgres) throw new Error("Expected service children after start");
    const gate = deferred();
    api.killFailure = new Error("api could not be stopped");
    worker.exitGate = gate.promise;
    runtime.fetchFails = options.restoreFails ?? false;
    const callsBefore = runtime.calls.length;
    let databaseStopSaw: { siblingExited: boolean; childCount: number } | undefined;
    runtime.onDatabaseStop = () => {
      databaseStopSaw ??= { siblingExited: worker.exitCode !== null, childCount: children.length };
    };
    const restart = controller.restartLocalRuntime().then(
      () => null,
      (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
    );
    await vi.waitFor(() => {
      expect(api.signals).toContain("SIGTERM");
      expect(worker.signals).toContain("SIGTERM");
    });
    expect(api.exitCode).toBeNull();
    expect(worker.exitCode).toBeNull();
    return {
      runtime,
      controller,
      children,
      previous,
      postgres,
      gate,
      callsBefore,
      restart,
      databaseStop: () => databaseStopSaw,
    };
  }

  it("stops managed services and the database, restarts Rakazo's own runtime, then starts services", async () => {
    const { deps, runtime, ownCli, children } = harness();
    const controller = new NativeStackController(deps);
    expect((await controller.start()).phase).toBe("ready");
    const initialChildren = [...children];
    const callsBefore = runtime.calls.length;

    await controller.restartLocalRuntime();

    expect(controller.state().phase).toBe("ready");
    const restartCalls = runtime.calls.slice(callsBefore);
    expect(system({ calls: restartCalls }, "stop")).toHaveLength(1);
    expect(system({ calls: restartCalls }, "start")).toHaveLength(1);
    const lifecycle = restartCalls
      .filter((call) => call.args[0] === "system" && ["stop", "start"].includes(call.args[1] ?? ""))
      .map((call) => [call.binary, call.args[1]]);
    expect(lifecycle).toEqual([
      [ownCli, "stop"],
      [ownCli, "start"],
    ]);
    const stop = system({ calls: restartCalls }, "stop")[0];
    expect(stop?.databaseRunning).toBe(false);
    expect(initialChildren.every((child) => child.exitCode !== null)).toBe(true);
    expect(runtime.running).toBe(true);
    expect(runtime.database?.running).toBe(true);
    expect(controller.hasProcesses()).toBe(true);
    await controller.stop();
  });

  it("refuses to stop a running runtime that is not Rakazo's own", async () => {
    const { deps, runtime } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const callsBefore = runtime.calls.length;
    runtime.installRoot = "/opt/someone-else/container";
    runtime.appRoot = "/opt/someone-else/data";

    await expect(controller.restartLocalRuntime()).rejects.toThrow(/not Rakazo's own/);

    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(0);
    expect(runtime.database?.running).toBe(true);
    expect(controller.hasProcesses()).toBe(true);
    expect(controller.state().phase).toBe("ready");
    await controller.stop();
  });

  it("refuses a runtime that uses another app data directory", async () => {
    const { deps, runtime } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const callsBefore = runtime.calls.length;
    runtime.appRoot = path.join(stackDir, "other-vm");

    await expect(controller.restartLocalRuntime()).rejects.toThrow(/own computer data/);

    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(0);
    expect(runtime.database?.running).toBe(true);
    expect(controller.hasProcesses()).toBe(true);
    await controller.stop();
  });

  it("refuses while an active guest computer is running", async () => {
    const { deps, runtime } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const callsBefore = runtime.calls.length;
    runtime.containers.push({
      id: "rakazo-guest",
      state: "running",
      labels: { "rakazo.bot-id": "bot-a" },
    });

    await expect(controller.restartLocalRuntime()).rejects.toThrow(/active computers/);

    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(0);
    expect(runtime.database?.running).toBe(true);
    expect(controller.hasProcesses()).toBe(true);
    expect(controller.state().phase).toBe("ready");
    expect(runtime.containers).toHaveLength(1);
    await controller.stop();
  });

  it("refuses unrelated containers and a database VM with another owner", async () => {
    const { deps, runtime } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const callsBefore = runtime.calls.length;
    runtime.containers.push({ id: "unrelated", state: "running" });

    await expect(controller.restartLocalRuntime()).rejects.toThrow(/Other containers/);
    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(0);
    expect(runtime.database?.running).toBe(true);

    runtime.containers = [];
    runtime.databaseLabels = { "rakazo.bot-id": "not-a-database" };
    await expect(controller.restartLocalRuntime()).rejects.toThrow(/not owned by this stack/);
    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(0);
    expect(controller.hasProcesses()).toBe(true);
    await controller.stop();
  });

  it.each([
    ["unreadable", "not json"],
    ["malformed", JSON.stringify({ status: "running", server: { version: "1.7.1" } })],
    [
      "relative app root",
      JSON.stringify({
        status: "running",
        server: { version: "1.7.1" },
        paths: { installRoot: "relative", appRoot: "vm" },
      }),
    ],
  ])("refuses an unknown or %s runtime state", async (_, statusOutput) => {
    const { deps, runtime } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const callsBefore = runtime.calls.length;
    runtime.statusOutput = statusOutput;

    await expect(controller.restartLocalRuntime()).rejects.toThrow(/computer runtime/);

    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(0);
    expect(runtime.database?.running).toBe(true);
    expect(controller.hasProcesses()).toBe(true);
    await controller.stop();
  });

  it("revalidates before stopping the runtime and restores services when a guest appears", async () => {
    const { deps, runtime } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const callsBefore = runtime.calls.length;
    runtime.onDatabaseStop = () => {
      runtime.onDatabaseStop = undefined;
      runtime.containers.push({
        id: "rakazo-late",
        state: "running",
        labels: { "rakazo.bot-id": "bot-late" },
      });
    };

    await expect(controller.restartLocalRuntime()).rejects.toThrow(
      /active computers.*restarted its local services/,
    );

    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(0);
    expect(controller.state().phase).toBe("ready");
    expect(runtime.database?.running).toBe(true);
    expect(controller.hasProcesses()).toBe(true);
    await controller.stop();
  });

  it("restores services through normal start when stopping the runtime fails", async () => {
    const { deps, runtime } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const callsBefore = runtime.calls.length;
    runtime.failSystemStop = true;

    await expect(controller.restartLocalRuntime()).rejects.toThrow(
      /could not stop its computer runtime.*restarted its local services/,
    );

    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(1);
    expect(controller.state().phase).toBe("ready");
    expect(runtime.database?.running).toBe(true);
    expect(controller.hasProcesses()).toBe(true);
    await controller.stop();
  });

  it("fails clearly when services cannot be restored after the runtime stop fails", async () => {
    const { deps, runtime } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    runtime.failSystemStop = true;
    runtime.fetchFails = true;

    await expect(controller.restartLocalRuntime()).rejects.toThrow(
      /could not stop its computer runtime.*could not restart its local services/,
    );

    expect(controller.state().phase).toBe("failed");
    expect(controller.hasProcesses()).toBe(false);
    await controller.stop();
  });

  it("serializes concurrent restarts and a stop requested during one", async () => {
    const { deps, runtime } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const callsBefore = runtime.calls.length;
    const gate = deferred();
    runtime.stopGate = gate.promise;

    const first = controller.restartLocalRuntime();
    const second = controller.restartLocalRuntime();
    expect(second).toBe(first);
    await vi.waitFor(() =>
      expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(1),
    );
    const stopping = controller.stop();
    await stopping;
    await first;

    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(1);
    expect(system({ calls: runtime.calls.slice(callsBefore) }, "start")).toHaveLength(0);
    expect(controller.state().phase).toBe("idle");
    expect(controller.hasProcesses()).toBe(false);
  });

  it.each(["stop", "quit"])("cancels blocked startup and queued starts on %s", async (action) => {
    const { deps, runtime } = harness();
    const controller = new NativeStackController(deps);
    await controller.start();
    const callsBefore = runtime.calls.length;
    const gate = deferred();
    runtime.startGate = gate.promise;

    const restart = controller.restartLocalRuntime();
    await vi.waitFor(() =>
      expect(system({ calls: runtime.calls.slice(callsBefore) }, "start")).toHaveLength(1),
    );
    const queued = controller.start();
    const stopping = action === "quit" ? controller.stopBeforeQuit() : controller.stop();
    expect(stopping).not.toBeNull();
    await stopping;
    await Promise.all([restart, queued]);

    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(1);
    expect(system({ calls: runtime.calls.slice(callsBefore) }, "start")).toHaveLength(1);
    expect(controller.state().phase).toBe("idle");
    expect(controller.hasProcesses()).toBe(false);
    gate.resolve();
    await Promise.resolve();
    expect(controller.state().phase).toBe("idle");
    expect(controller.hasProcesses()).toBe(false);
  });

  it("waits for a stopping sibling, restores services and reports the original stop failure", async () => {
    const {
      runtime,
      controller,
      children,
      previous,
      postgres,
      gate,
      callsBefore,
      restart,
      databaseStop,
    } = await stopFailureDuringRestart();
    try {
      expect(postgres.signals).not.toContain("SIGINT");
      expect(runtime.database?.running).toBe(true);
      expect(children).toHaveLength(previous.length);
      expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(0);
    } finally {
      gate.resolve();
    }

    const error = await restart;
    if (!(error instanceof Error)) throw new Error("Restart should report the failed stop");
    expect(error.message).toContain("api could not be stopped");
    expect(error.message).toMatch(/restarted its local services/);
    expect(databaseStop()).toEqual({ siblingExited: true, childCount: previous.length });
    expect(postgres.signals).toContain("SIGINT");
    expect(previous.every((child) => child.exitCode !== null)).toBe(true);
    expect(children.length).toBeGreaterThan(previous.length);
    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(0);
    expect(controller.state().phase).toBe("ready");
    expect(runtime.running).toBe(true);
    expect(runtime.database?.running).toBe(true);
    expect(controller.hasProcesses()).toBe(true);
    await controller.stop();
  });

  it("fails clearly when a failed service shutdown cannot be restored", async () => {
    const { runtime, controller, children, previous, gate, callsBefore, restart } =
      await stopFailureDuringRestart({ restoreFails: true });
    gate.resolve();

    const error = await restart;
    if (!(error instanceof Error)) throw new Error("Restart should report the failed restore");
    expect(error.message).toContain("api could not be stopped");
    expect(error.message).toMatch(/could not restart its local services/);
    expect(previous.every((child) => child.exitCode !== null)).toBe(true);
    expect(children.length).toBeGreaterThan(previous.length);
    expect(children.every((child) => child.exitCode !== null)).toBe(true);
    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(0);
    expect(controller.state().phase).toBe("failed");
    expect(controller.hasProcesses()).toBe(false);
    await controller.stop();
  });
});
