import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunDocker } from "./docker-cli.js";
import { STACK_ENV_TEMPLATE } from "./local-stack.js";
import {
  CONTAINER_RUNTIME_VERSION,
  resolveContainerRuntime,
  USER_CONTAINER_CLI,
} from "./mac-runtime.js";
import { DATABASE_CONTAINER, NativeStackController } from "./native-stack.js";
import {
  dockerFail,
  dockerOk,
  fakeProcesses,
  fakeRuntime,
  fakeRuntimeCli,
  nativeStackTestDeps,
  STACK_ENV,
} from "./native-stack.test-support.js";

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
  await writeFile(path.join(resourceDir, STACK_ENV_TEMPLATE), STACK_ENV);
});
afterEach(async () => {
  await rm(path.dirname(stackDir), { recursive: true, force: true });
});

function harness() {
  const ownInstallRoot = path.join(stackDir, "runtime", `container-${CONTAINER_RUNTIME_VERSION}`);
  const ownCli = path.join(ownInstallRoot, "bin", "container");
  const realOwnCli = path.join(realpathSync(ownInstallRoot), "bin", "container");
  const vmDir = path.join(stackDir, "vm");
  const runtime = { ...fakeRuntime(), installRoot: ownInstallRoot, appRoot: vmDir };
  const { children, spawn, forkNode } = fakeProcesses(runtime);
  let nextPort = 40000;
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
  const runtimeCli = (binary: string) =>
    binary === ownCli ||
    binary === realOwnCli ||
    binary === path.join(runtime.installRoot, "bin", "container") ||
    binary === USER_CONTAINER_CLI;
  const exists = (file: string) =>
    file === ownCli ||
    file === realOwnCli ||
    file === path.join(runtime.installRoot, "bin", "container") ||
    file === path.join(vmDir, "kernels", "default.kernel-arm64");
  const run: RunDocker = async (binary, args, options) => {
    if (binary === "/bin/launchctl") {
      runtime.calls.push({ binary, args, databaseRunning: runtime.database?.running });
      return runtime.running
        ? dockerOk(`\tenvironment = {\n\t\tCONTAINER_INSTALL_ROOT => ${runtime.installRoot}\n\t}`)
        : dockerFail(113);
    }
    if (binary === "/bin/ps") return dockerFail(1);
    if (!runtimeCli(binary)) return dockerOk();
    runtime.calls.push({ binary, args, databaseRunning: runtime.database?.running });
    if (options.signal?.aborted) return dockerFail(130);
    const command = args.join(" ");
    if (command === "system status --format json") {
      if (runtime.statusOutput !== undefined) return dockerOk(runtime.statusOutput);
      return dockerOk(
        JSON.stringify({
          status: runtime.running ? "running" : "stopped",
          server: { version: "1.7.1" },
          paths: { installRoot: runtime.installRoot, appRoot: runtime.appRoot },
        }),
      );
    }
    if (args[0] === "system" && args[1] === "start") {
      if (!(await paused(runtime.startGate, options.signal))) return dockerFail(130);
      runtime.running = true;
      return dockerOk();
    }
    if (args[0] === "system" && args[1] === "stop") {
      if (!(await paused(runtime.stopGate, options.signal))) return dockerFail(130);
      if (runtime.failSystemStop) return dockerFail(1, "stop failed");
      runtime.running = false;
      return dockerOk();
    }
    if (args[0] === "system" && args[1] === "kernel") return dockerOk();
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
      return dockerOk(JSON.stringify(records));
    }
    return fakeRuntimeCli(runtime, args) ?? dockerOk();
  };
  const deps = nativeStackTestDeps(
    {
      stackDir,
      resourceDir,
      runtime,
      run,
      spawn,
      forkNode,
      allocatePort: async () => nextPort++,
      containerRuntime: (input) => resolveContainerRuntime(input, async () => ownCli),
    },
    { exists, healthTimeoutMs: 25 },
  );
  return { deps, runtime, ownCli, children };
}

const system = <T extends { args: string[] }>(runtime: { calls: T[] }, verb: string): T[] =>
  runtime.calls.filter((call) => call.args[0] === "system" && call.args[1] === verb);

describe("NativeStackController.restartLocalRuntime", () => {
  async function started() {
    const { deps, runtime, ownCli, children } = harness();
    const controller = new NativeStackController(deps);
    const state = await controller.start();
    return { controller, runtime, ownCli, children, callsBefore: runtime.calls.length, state };
  }

  async function expectRestartRefused(
    error: RegExp,
    mutate: (runtime: ReturnType<typeof fakeRuntime>) => void,
  ) {
    const { controller, runtime, callsBefore } = await started();
    mutate(runtime);
    await expect(controller.restartLocalRuntime()).rejects.toThrow(error);
    expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(0);
    expect(runtime.database?.running).toBe(true);
    expect(controller.hasProcesses()).toBe(true);
    return { controller, runtime };
  }

  async function stopFailureDuringRestart(options: { restoreFails?: boolean } = {}) {
    const { controller, runtime, children, callsBefore } = await started();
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
      expect(worker.signals).toEqual(["SIGTERM"]);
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
    const { controller, runtime, ownCli, children, callsBefore, state } = await started();
    expect(state.phase).toBe("ready");
    const initialChildren = [...children];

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
    const { controller } = await expectRestartRefused(/not Rakazo's own/, (runtime) => {
      runtime.installRoot = "/opt/someone-else/container";
      runtime.appRoot = "/opt/someone-else/data";
    });
    expect(controller.state().phase).toBe("ready");
    await controller.stop();
  });

  it("refuses a runtime that uses another app data directory", async () => {
    const { controller } = await expectRestartRefused(/own computer data/, (runtime) => {
      runtime.appRoot = path.join(stackDir, "other-vm");
    });
    await controller.stop();
  });

  it("refuses while an active guest computer is running", async () => {
    const { controller, runtime } = await expectRestartRefused(/active computers/, (runtime) => {
      runtime.containers.push({
        id: "rakazo-guest",
        state: "running",
        labels: { "rakazo.bot-id": "bot-a" },
      });
    });
    expect(controller.state().phase).toBe("ready");
    expect(runtime.containers).toHaveLength(1);
    await controller.stop();
  });

  it("refuses unrelated containers and a database VM with another owner", async () => {
    const { controller, runtime, callsBefore } = await started();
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
    const { controller } = await expectRestartRefused(/computer runtime/, (runtime) => {
      runtime.statusOutput = statusOutput;
    });
    await controller.stop();
  });

  it("revalidates before stopping the runtime and restores services when a guest appears", async () => {
    const { controller } = await expectRestartRefused(
      /active computers.*restarted its local services/,
      (runtime) => {
        runtime.onDatabaseStop = () => {
          runtime.onDatabaseStop = undefined;
          runtime.containers.push({
            id: "rakazo-late",
            state: "running",
            labels: { "rakazo.bot-id": "bot-late" },
          });
        };
      },
    );
    expect(controller.state().phase).toBe("ready");
    await controller.stop();
  });

  it("restores services through normal start when stopping the runtime fails", async () => {
    const { controller, runtime, callsBefore } = await started();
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
    const { controller, runtime } = await started();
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
    const { controller, runtime, callsBefore } = await started();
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

  it("does not stop the new services again for a start requested during a restart", async () => {
    const { controller, runtime, children, callsBefore } = await started();
    const serviceCount = children.length;
    const gate = deferred();
    runtime.stopGate = gate.promise;

    const restart = controller.restartLocalRuntime();
    await vi.waitFor(() =>
      expect(system({ calls: runtime.calls.slice(callsBefore) }, "stop")).toHaveLength(1),
    );
    const queued = controller.start();
    gate.resolve();
    await restart;

    expect((await queued).phase).toBe("ready");
    expect(children).toHaveLength(serviceCount * 2);
    expect(children.slice(serviceCount).every((child) => child.exitCode === null)).toBe(true);
    await controller.stop();
  });

  it.each(["stop", "quit"])("cancels blocked startup and queued starts on %s", async (action) => {
    const { controller, runtime, callsBefore } = await started();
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
