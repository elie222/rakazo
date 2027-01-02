import type {
  CreateSandboxFromSnapshotOptions,
  CreateSandboxOptions,
  FileInfo,
  LifecyclePolicyOptions,
  ProcessCommand,
  ProcessResult,
  RunOptions,
  SandboxState,
  WaitOptions,
} from "@daytona/sdk/v2";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  RequestTimeoutError,
} from "@daytona/sdk/v2";
import { parse } from "shell-quote";
import { vi } from "vitest";
import {
  desktopCommandResponder,
  simpleCommand,
} from "../../../computers/screens/linux-desktop.test-support.js";
import type { DaytonaSandbox, DaytonaSandboxSdk } from "./daytona-sandbox.js";
import { DaytonaSandboxProvider } from "./daytona-sandbox.js";

export function processResult(exitCode: number, output: string, stderr = ""): ProcessResult {
  return {
    processId: "proc-1",
    reason: "exited",
    exitCode,
    output,
    stdout: output,
    stderr,
    logs: [],
  };
}

export function daytonaFixture(
  options: {
    id?: string;
    createdId?: string;
    state?: SandboxState;
    later?: SandboxState[];
    prepareFails?: boolean;
  } = {},
) {
  const remote: {
    id: string;
    name?: string;
    missing: boolean;
    state: SandboxState;
  } = {
    id: options.id ?? "daytona-box",
    missing: options.state === undefined,
    state: options.state ?? "started",
  };
  const transitions = [...(options.later ?? [])];
  const notFound = () =>
    new NotFoundError(`Sandbox with ID or name ${remote.id} not found`, { statusCode: 404 });
  const sync = () => {
    if (remote.missing) throw notFound();
    sandbox.id = remote.id;
    sandbox.state = remote.state;
  };
  const settle = (state: SandboxState) => {
    remote.state = state;
    sync();
  };

  const files = new Map<string, Buffer>();
  const modes = new Map<string, string>();
  const screenRegistry = desktopCommandResponder();
  const runCommand = vi.fn(
    async (command: ProcessCommand, runOptions?: RunOptions): Promise<ProcessResult> => {
      const cmd =
        typeof command === "string" ? command : "cmd" in command ? (command.cmd ?? "") : "";
      const registryResult = screenRegistry(cmd);
      if (registryResult) return processResult(registryResult.exitCode, registryResult.stdout);
      if (options.prepareFails && cmd.startsWith("mkdir -p -- ")) {
        return processResult(1, "could not create Daytona workspace");
      }
      if (cmd.startsWith("chmod 700 -- ")) {
        for (const match of cmd.matchAll(/'([^']+)'/g)) modes.set(match[1]!, "0755");
      }
      const parsed = parse(cmd);
      const argv = parsed.filter((token): token is string => typeof token === "string");
      if (argv.length !== parsed.length) return processResult(0, "");
      const { exitCode = 0, stdout = "" } = simpleCommand(
        argv,
        (runOptions?.env as Record<string, string> | undefined) ?? {},
      );
      return processResult(exitCode, stdout);
    },
  );
  const writeBytes = vi.fn(
    async (target: string, content: Uint8Array | ArrayBuffer | ArrayBufferView) => {
      const buf =
        content instanceof ArrayBuffer
          ? Buffer.from(content)
          : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
      files.set(target, buf);
      modes.set(target, modes.get(target) ?? "0644");
    },
  );
  const readBytes = vi.fn(async (target: string): Promise<Uint8Array> => {
    const content = files.get(target);
    return content ? new Uint8Array(content) : new Uint8Array();
  });
  const list = vi.fn(async (directory: string) => {
    const prefix = `${directory.replace(/\/$/, "")}/`;
    const entries = new Map<string, FileInfo>();
    for (const [target, content] of files) {
      if (!target.startsWith(prefix)) continue;
      const remainder = target.slice(prefix.length);
      const [name, ...rest] = remainder.split("/");
      if (!name) continue;
      entries.set(
        name,
        fileInfo(
          name,
          rest.length > 0,
          rest.length ? 0 : content.byteLength,
          modes.get(target),
          `${prefix}${name}`,
        ),
      );
    }
    return { items: [...entries.values()] };
  });

  const refreshData = vi.fn(async () => {
    const next = transitions.shift();
    if (next) settle(next);
    sync();
  });
  const start = vi.fn(async () => {
    if (remote.missing) throw notFound();
    if (remote.state === "error") {
      throw new BadRequestError("Sandbox is in an errored state", { statusCode: 400 });
    }
    if (remote.state !== "stopped") {
      throw new ConflictError("Sandbox state change in progress", { statusCode: 409 });
    }
    settle("started");
  });
  const resume = vi.fn(async () => {
    if (remote.missing) throw notFound();
    if (remote.state !== "paused") {
      throw new ConflictError("Sandbox state change in progress", { statusCode: 409 });
    }
    settle("started");
  });
  const wait = vi.fn(async (_waitOptions?: WaitOptions) => {
    if (remote.state === "stopping") {
      throw new RequestTimeoutError("Sandbox failed to become ready within the timeout period");
    }
    settle("started");
    return sandbox;
  });
  const stop = vi.fn(async () => {
    if (remote.missing) throw notFound();
    if (!["started", "paused"].includes(remote.state)) {
      throw ["stopped", "error"].includes(remote.state)
        ? new BadRequestError(`Sandbox is ${remote.state}`, { statusCode: 400 })
        : new ConflictError("Sandbox state change in progress", { statusCode: 409 });
    }
    settle("stopped");
  });
  const deleteSandbox = vi.fn(async () => {
    if (remote.missing) throw notFound();
    remote.missing = true;
  });
  const expireSignedPreviewLinks = vi.fn(async () => undefined);
  const updateLifecyclePolicy = vi.fn(async (_policy?: LifecyclePolicyOptions) => ({
    wakeOnRequest: false,
  }));
  const signedPreviewLink = vi.fn(async (port: number) => ({
    url: `https://${port}-preview.proxy.daytona.test`,
    token: "preview-token",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  }));

  const sandbox: Omit<DaytonaSandbox, "id" | "state"> & {
    id: string;
    state: SandboxState;
    fs: { writeBytes: typeof writeBytes; readBytes: typeof readBytes; list: typeof list };
    ports: {
      signedPreviewLink: typeof signedPreviewLink;
      expireSignedPreviewLinks: typeof expireSignedPreviewLinks;
    };
  } = {
    id: remote.id,
    state: remote.state,
    user: "daytona",
    startPending: false,
    process: { run: runCommand },
    fs: {
      writeBytes,
      readBytes,
      list,
      stat: vi.fn(async (target: string) =>
        fileInfo(
          target.split("/").at(-1) ?? target,
          false,
          files.get(target)?.byteLength ?? 0,
          modes.get(target),
          target,
        ),
      ),
    },
    ports: {
      signedPreviewLink,
      expireSignedPreviewLinks,
    },
    computerUse: {
      stop: vi.fn(async () => ({ status: {}, message: "stopped" })),
    },
    resetIdleTimer: vi.fn(async () => ({ wakeOnRequest: false })),
    persistent: true,
    lifecyclePolicy: undefined,
    updateLifecyclePolicy,
    refreshData,
    start,
    resume,
    wait,
    stop,
    delete: deleteSandbox,
  };

  const create = vi.fn(async (params: CreateSandboxOptions) => {
    Object.assign(remote, {
      id: options.createdId ?? options.id ?? "daytona-box",
      name: params.name,
      missing: false,
    });
    settle("started");
    return sandbox;
  });
  const createFromSnapshot = vi.fn(
    async (_snapshot: string, params?: CreateSandboxFromSnapshotOptions) => {
      Object.assign(remote, {
        id: options.createdId ?? options.id ?? "daytona-box",
        name: params?.name,
        missing: false,
      });
      settle("started");
      return sandbox;
    },
  );
  const get = vi.fn(async (id: string) => {
    if (id !== remote.id) throw notFound();
    sync();
    return sandbox;
  });
  const findByName = vi.fn(async (name: string) => {
    if (remote.missing || name !== remote.name) return [];
    sync();
    return [sandbox];
  });
  const client = { create, createFromSnapshot, get, findByName } satisfies DaytonaSandboxSdk;

  return {
    options,
    remote,
    sandbox,
    client,
    create,
    createFromSnapshot,
    get,
    findByName,
    runCommand,
    refreshData,
    start,
    resume,
    wait,
    stop,
    deleteSandbox,
    signedPreviewLink,
    expireSignedPreviewLinks,
    updateLifecyclePolicy,
  };
}

export function fileInfo(
  name: string,
  isDir: boolean,
  size: number,
  mode = "0644",
  fullPath = `/home/daytona/rakazo-home/${name}`,
): FileInfo {
  return {
    group: "daytona",
    isDir,
    modTime: "",
    modifiedAt: "2026-01-01T00:00:00Z",
    mode: mode === "0755" ? "-rwxr-xr-x" : "-rw-r--r--",
    name,
    owner: "daytona",
    path: fullPath,
    permissions: mode,
    size,
  };
}

/** The real Daytona adapter over one in-memory sandbox. */
export function emulatedDaytona() {
  const fixture = daytonaFixture();
  return { fixture, provider: new DaytonaSandboxProvider({}, fixture.client) };
}
