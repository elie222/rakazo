import { createHash } from "node:crypto";
import type { UnreferencedMachine, UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import { SandboxRateLimitError } from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { ComputerSizeSchema } from "@rakazo/contracts";
import { withAbort } from "@rakazo/core";
import type { Sandbox } from "@zipbox/sdk";
import type {
  CommandResult,
  CommandStartOpts,
  RemoteDesktop,
  RemoteDesktopSdk,
} from "../../../computers/sandbox/remote-desktop-sandbox.js";
import {
  listRemoteEntries,
  RemoteDesktopSandboxProvider,
  remoteEntryInfo,
} from "../../../computers/sandbox/remote-desktop-sandbox.js";
import {
  deleteUnreferencedMachine,
  recordUnreferencedMachine,
} from "../../../computers/sandbox/sandbox-cleanup.js";
import {
  isSandboxNotFoundError,
  pauseAfterUnsafeCommand,
  SandboxPausedError,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";
import { shellQuote } from "../../../computers/screens/computer-support.js";

/** Zipbox has no templates: every box starts from ZipOS and the shared prepare step adds the rest. */
const ZIPBOX_TEMPLATE = "zipos";
/** The desktop gateway serves every screen and terminal on this port. */
const SCREEN_PORT = 6100;
/** Parallel file transfers per batch. */
const FILE_CONCURRENCY = 8;
/** The shared desktop runtime keeps its files under /home/user. A box's whole disk persists. */
const MAKE_HOME = "mkdir -p /home/user";

export type ZipboxTier = "m" | "l" | "xl";
/** The Zipbox tier with each computer size's memory; Zipbox gives those tiers 4, 6 and 12 vCPUs. */
const TIERS: Record<ComputerSize, ZipboxTier> = { standard: "m", large: "l", xlarge: "xl" };

export interface ZipboxRunResult {
  stdout: string;
  stderr: string;
  /** Null only when the box could not tell how the command ended. */
  exitCode: number | null;
  timedOut: boolean;
}

export interface ZipboxRunOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Names the command once the box has started it. */
  onStart: (commandId: string) => void;
}

/** The part of a Zipbox box the adapter uses. */
export interface ZipboxBox {
  readonly id: string;
  /** A foreground command: the box ends it when its stream is disconnected. */
  run(command: string, options: ZipboxRunOptions): Promise<ZipboxRunResult>;
  kill(commandId: string): Promise<void>;
  read(path: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** The directory must exist. */
  write(path: string, data: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** Publishes a port at a public HTTPS URL and returns it. */
  publish(port: number): Promise<string>;
}

/** The Zipbox SDK calls the adapter makes; tests pass an in-memory stand-in. */
export interface ZipboxApi {
  /** Creates the box with this name, or returns the account's box that already has it. */
  create(name: string, tier: ZipboxTier): Promise<ZipboxBox>;
  get(id: string): Promise<{ status: string | null; tier: string | null }>;
  /** A handle on a box, without a network call. */
  box(id: string): ZipboxBox;
  /** Waits until the box answers again. */
  resume(id: string): Promise<void>;
  /** Waits until the pause has landed. */
  pause(id: string): Promise<void>;
  /** Waits until the box is gone and its name is free for the next create. */
  delete(id: string): Promise<void>;
}

/** The SDK loads only when a Zipbox computer is used, never in the default runtime. */
async function nativeZipboxApi(apiKey: string): Promise<ZipboxApi> {
  const { Zipbox } = await import("@zipbox/sdk");
  const zipbox = new Zipbox({ apiKey });
  return {
    create: async (name, tier) => zipboxBox(await zipbox.sandboxes.create({ name, tier })),
    get: async (id) => {
      const sandbox = await zipbox.sandboxes.get(id);
      return { status: sandbox.status, tier: sandbox.tier };
    },
    box: (id) => zipboxBox(zipbox.sandbox(id)),
    resume: async (id) => {
      await zipbox.sandboxes.resume(id);
    },
    pause: async (id) => {
      await zipbox.sandboxes.pause(id);
    },
    delete: (id) => zipbox.sandboxes.delete(id),
  };
}

function zipboxBox(sandbox: Sandbox): ZipboxBox {
  return {
    id: sandbox.id,
    // `exec` drops the exit's `timedOut`, so the stream is collected here.
    run: async (command, { onStart, signal, timeoutMs, ...options }) => {
      let stdout = "";
      let stderr = "";
      for await (const event of sandbox.execStream(command, {
        ...options,
        ...(timeoutMs !== undefined && { timeoutMs }),
        ...(signal && { signal }),
      })) {
        if (event.type === "start") onStart(event.id);
        else if (event.type === "stdout") stdout += event.data;
        else if (event.type === "stderr") stderr += event.data;
        else if (event.type === "exit")
          return { stdout, stderr, exitCode: event.exitCode, timedOut: event.timedOut };
      }
      throw new Error("Zipbox command stream ended without an exit");
    },
    kill: (commandId) => sandbox.commands.signal(commandId, "KILL"),
    read: (path, signal) => sandbox.files.read(path, signal ? { signal } : {}),
    write: (path, data, signal) => sandbox.files.write(path, data, signal ? { signal } : {}),
    publish: async (port) => (await sandbox.preview.create(port)).url,
  };
}

/** Zipbox owns the VM lifecycle; the shared Linux runtime owns each bot's desktop. */
export class ZipboxSandboxProvider extends RemoteDesktopSandboxProvider {
  private readonly remove: (id: string) => Promise<boolean>;

  constructor(
    options: {
      apiKey: string;
      onUnsafeStop?: (providerRef: string) => Promise<void>;
      unreferencedMachines?: UnreferencedMachineRecords;
    },
    load: () => Promise<ZipboxApi> = () => nativeZipboxApi(options.apiKey),
  ) {
    const sdk = zipboxSdk(load, options.onUnsafeStop, options.unreferencedMachines);
    super({
      id: "zipbox",
      label: "Zipbox",
      apiKey: options.apiKey,
      template: ZIPBOX_TEMPLATE,
      sdk,
      // Commands past their deadline come back as exit 124, never as an error.
      isTimeoutError: () => false,
    });
    this.remove = (id) => sdk.kill(id, { apiKey: options.apiKey });
  }

  /** False from the delete means the box was already gone. */
  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    await withAbort(this.remove(machine.machineId), signal);
  }
}

/**
 * A Zipbox account keeps every box name it has created, up to a limit, and a deleted box's name
 * comes back on its next create. Each bot therefore gets one name for good, never one per computer.
 */
export function zipboxBoxName(botId: string): string {
  return `rakazo-${createHash("sha256").update(botId).digest("hex").slice(0, 16)}`;
}

function zipboxSdk(
  load: () => Promise<ZipboxApi>,
  onUnsafeStop?: (providerRef: string) => Promise<void>,
  machines?: UnreferencedMachineRecords,
): RemoteDesktopSdk {
  let loaded: Promise<ZipboxApi> | undefined;
  const api = () => (loaded ??= load());
  const status = async (id: string) => {
    try {
      return await (await api()).get(id);
    } catch (error) {
      throw translate(error, id);
    }
  };
  // Pausing ends every command, so other instances are fenced off first.
  const safetyPause = (id: string) => async () => {
    let fenceError: unknown;
    try {
      await onUnsafeStop?.(id);
    } catch (error) {
      fenceError = error;
    }
    try {
      await (await api()).pause(id);
    } catch (error) {
      if (!isSandboxNotFoundError(translate(error, id))) throw error;
    }
    if (fenceError) throw fenceError;
  };
  const open = async (id: string) => openDesktop((await api()).box(id), status, safetyPause(id));
  return {
    create: async (_template, options, size) => {
      let box: ZipboxBox;
      try {
        box = await (await api()).create(
          zipboxBoxName(options.metadata.botId),
          TIERS[size ?? "standard"],
        );
      } catch (error) {
        throw translate(error);
      }
      const created = { provider: "zipbox", machineId: box.id, homeKey: options.metadata.botId };
      await recordUnreferencedMachine(machines, created);
      try {
        return await openDesktop(box, status, safetyPause(box.id));
      } catch (error) {
        // Nothing has the new computer's reference yet, so nothing else would delete it.
        await deleteUnreferencedMachine(machines, created, async () =>
          (await api()).delete(box.id),
        );
        throw error;
      }
    },
    connect: async (id) => {
      const current = gone(id, (await status(id)).status);
      if (current === "paused" || current === "stopping") {
        try {
          await (await api()).resume(id);
        } catch (error) {
          throw translate(error, id);
        }
      }
      return open(id);
    },
    connectRunning: async (id) => {
      const current = gone(id, (await status(id)).status);
      if (current === "paused" || current === "stopping")
        throw new SandboxPausedError("Zipbox box is paused; start it before using it");
      if (current !== "running") throw new Error(`Zipbox box is ${current}`);
      return open(id);
    },
    isStopped: async (id) => {
      const current = gone(id, (await status(id)).status);
      return current === "paused" || current === "stopping";
    },
    isRunning: async (id) => gone(id, (await status(id)).status) === "running",
    pause: async (id) => {
      let current: string;
      try {
        current = gone(id, (await status(id)).status);
      } catch (error) {
        if (isSandboxNotFoundError(error)) return;
        throw error;
      }
      if (current === "paused" || current === "stopping") return;
      try {
        await (await api()).pause(id);
      } catch (error) {
        throw translate(error, id);
      }
    },
    kill: async (id) => {
      try {
        await (await api()).delete(id);
        return true;
      } catch (error) {
        const translated = translate(error, id);
        if (isSandboxNotFoundError(translated)) return false;
        throw translated;
      }
    },
  };
}

/** Makes the runtime's home and publishes the desktop gateway. */
async function openDesktop(
  box: ZipboxBox,
  status: (id: string) => Promise<{ status: string | null; tier: string | null }>,
  pause: () => Promise<void>,
): Promise<RemoteDesktop> {
  await checked(box, MAKE_HOME, pause);
  let host: string;
  try {
    host = new URL(await box.publish(SCREEN_PORT)).host;
  } catch (error) {
    throw translateBoxError(error);
  }
  return {
    sandboxId: box.id,
    readSize: async () => {
      const { tier } = await status(box.id);
      return ComputerSizeSchema.options.find((size) => TIERS[size] === tier);
    },
    getHost: (port) => {
      if (port !== SCREEN_PORT) throw new Error(`Zipbox box publishes port ${SCREEN_PORT} only`);
      return host;
    },
    // Nothing on a Zipbox box stops on a clock; this only proves the box still runs.
    setTimeout: async () => {
      let current: string;
      try {
        current = gone(box.id, (await status(box.id)).status);
      } catch (error) {
        // The caller drops this handle on any throw. A rate limit says nothing about the box.
        if (error instanceof SandboxRateLimitError) return;
        throw error;
      }
      if (current !== "running") throw notRunning(`Zipbox box is ${current}`);
    },
    commands: { run: (command, options) => runCommand(box, command, options, pause) },
    files: {
      makeDir: async (path) => {
        await checked(box, `mkdir -p -- ${shellQuote(path)}`, pause);
        return true;
      },
      list: (path, options) =>
        listRemoteEntries(
          (command) => runCommand(box, command, { signal: options.signal }, pause),
          path,
        ),
      getInfo: (path, options) =>
        remoteEntryInfo(
          (command) => runCommand(box, command, { signal: options.signal }, pause),
          path,
        ),
      read: async (path, options) => {
        try {
          return await box.read(path, options.signal);
        } catch (error) {
          throw translateBoxError(error);
        }
      },
      write: async (files, options) => {
        if (!files.length) return;
        // Zipbox writes into an existing directory only.
        const parents = [...new Set(files.map((file) => parentOf(file.path)))];
        const made = await runCommand(
          box,
          `mkdir -p -- ${parents.map(shellQuote).join(" ")}`,
          { signal: options.signal },
          pause,
        );
        if (made.exitCode !== 0)
          throw new Error(made.stderr.trim() || `Zipbox mkdir failed with exit ${made.exitCode}`);
        for (let index = 0; index < files.length; index += FILE_CONCURRENCY) {
          await Promise.all(
            files.slice(index, index + FILE_CONCURRENCY).map(async (file) => {
              try {
                await box.write(file.path, new Uint8Array(file.data), options.signal);
              } catch (error) {
                throw translateBoxError(error);
              }
            }),
          );
        }
      },
    },
  };
}

async function checked(box: ZipboxBox, command: string, pause: () => Promise<void>) {
  const result = await runCommand(box, command, { timeoutMs: 60_000 }, pause);
  if (result.exitCode !== 0)
    throw new Error(result.stderr.trim() || `Zipbox command failed with exit ${result.exitCode}`);
}

const ABORTED: CommandResult = { exitCode: 130, stdout: "", stderr: "command aborted\n" };

/** A non-zero exit, a deadline, or an abort is a result; only transport failures throw. */
async function runCommand(
  box: ZipboxBox,
  command: string,
  options: CommandStartOpts,
  pause: () => Promise<void>,
): Promise<CommandResult> {
  const { signal, timeoutMs, cwd, envs } = options;
  // Nothing was started, so there is no remote process to stop.
  if (signal?.aborted) return ABORTED;
  let commandId: string | undefined;
  try {
    const result = await box.run(command, {
      ...(cwd !== undefined && { cwd }),
      ...(envs && { env: envs }),
      ...(timeoutMs !== undefined && { timeoutMs }),
      ...(signal && { signal }),
      onStart: (id) => {
        commandId = id;
      },
    });
    if (result.timedOut) return timedOut(timeoutMs);
    if (result.exitCode === null) throw new Error("Zipbox could not tell how the command ended");
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    if (!signal?.aborted) throw translateBoxError(error);
    // The box ends a command whose stream disconnected; one that had started is also killed by
    // id, so it is stopped before this returns.
    if (commandId !== undefined) await stopCommand(box, commandId, pause);
    return ABORTED;
  }
}

/** A kill that fails leaves the command's fate unknown, so the box is paused instead. */
async function stopCommand(box: ZipboxBox, commandId: string, pause: () => Promise<void>) {
  try {
    await box.kill(commandId);
  } catch (error) {
    // The command had already exited.
    if (errorCode(error) === "not_found") return;
    await pauseAfterUnsafeCommand("Zipbox", pause, error);
  }
}

function timedOut(timeoutMs: number | undefined): CommandResult {
  const message = `command timed out after ${timeoutMs ?? 60_000} ms\n`;
  return { exitCode: 124, stdout: "", stderr: message, error: message };
}

function parentOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

function errorCode(error: unknown): unknown {
  return error instanceof Error ? (error as { code?: unknown }).code : undefined;
}

function notRunning(message: string, cause?: unknown): Error {
  const error = new Error(message, { cause });
  error.name = "SandboxNotRunningError";
  return error;
}

/** A box being deleted, or one already deleted, is gone. */
function gone(id: string, status: string | null): string {
  if (status === "deleting" || status === "destroyed")
    throw sandboxNotFoundError(`Zipbox box ${id} is ${status}`);
  return status ?? "unknown";
}

/** Control-plane calls: a 404 there means the box itself is gone. */
function translate(error: unknown, id?: string): unknown {
  const code = errorCode(error);
  if (code === "rate_limited") return new SandboxRateLimitError({ cause: error });
  if (id && code === "not_found")
    return sandboxNotFoundError(`Zipbox box ${id} not found`, { cause: error });
  return error;
}

/**
 * Calls to the box itself: a 404 is a missing file or command. A paused, deleting or deleted box
 * ends the call with `box_not_running` or `conflict`; the shared adapter resumes it on the next
 * connect, which proves it gone when it is.
 */
function translateBoxError(error: unknown): unknown {
  const code = errorCode(error);
  if (code === "rate_limited") return new SandboxRateLimitError({ cause: error });
  if (code === "box_not_running" || code === "conflict")
    return notRunning(error instanceof Error ? error.message : String(error), error);
  return error;
}
