import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  ComputerRef,
  ScreenSession,
  UnreferencedMachine,
  UnreferencedMachineRecords,
} from "@rakazo/adapter-kit";
import {
  SandboxProviderAccountError,
  SandboxRateLimitError,
  SandboxSizeUnavailableError,
  SandboxUnresponsiveError,
} from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { ComputerSizeSchema } from "@rakazo/contracts";
import { ClientError, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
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
  isSandboxGoneError,
  isSandboxNotFoundError,
  pauseAfterUnsafeCommand,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";
import { shellQuote } from "../../../computers/screens/computer-support.js";

/** The same Ubuntu image on every provider SandboxPlease routes to. */
export const SANDBOXPLEASE_TEMPLATE = "sandboxplease/base";
/** The longest lifetime every provider allows on SandboxPlease credits; it cannot be extended. */
const LIFETIME_S = 3_600;
/** Seconds `timeout` waits after SIGTERM before it kills the command's process group. */
const KILL_AFTER_S = 5;
/** The request outlives the command's own deadline, so the deadline always comes back as exit 124. */
const EXEC_GRACE_S = 30;
const DEFAULT_TIMEOUT_MS = 60_000;
/** Parallel file transfers per batch, well under SandboxPlease's per-key request rate. */
const FILE_CONCURRENCY = 8;
const PREPARE_WORKSPACE =
  'mkdir -p /home/user/rakazo-home 2>/dev/null || { sudo -n mkdir -p /home/user/rakazo-home && sudo -n chown "$(id -u):$(id -g)" /home/user /home/user/rakazo-home; }';
export const SANDBOXPLEASE_NO_SCREEN =
  "SandboxPlease computers have no screen. Commands and files still work.";

class SandboxPleaseNoScreenError extends ClientError {
  constructor() {
    super("BAD_REQUEST", SANDBOXPLEASE_NO_SCREEN);
    this.name = "SandboxPleaseNoScreenError";
  }
}

export interface SandboxPleaseExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** The part of a SandboxPlease sandbox the adapter uses, shaped like the SDK's `Sandbox`. */
export interface SandboxPleaseMachine {
  readonly id: string;
  readonly status: "running" | "paused" | "killed";
  readonly size: { name: string };
  exec(
    cmd: string,
    options: { cwd?: string; env?: Record<string, string>; timeout?: number },
  ): Promise<SandboxPleaseExecResult>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  kill(): Promise<void>;
  files: {
    write(path: string, content: Uint8Array): Promise<void>;
    readBytes(path: string): Promise<Uint8Array>;
  };
}

export interface SandboxPleaseCreateParams {
  sandbox: string;
  size: ComputerSize;
  template: string;
  timeout: number;
  provider: { require: "pause"[]; allow_fallbacks: boolean };
}

/** The SandboxPlease SDK calls the adapter makes; tests pass an in-memory stand-in. */
export interface SandboxPleaseApi {
  create(params: SandboxPleaseCreateParams): Promise<SandboxPleaseMachine>;
  get(id: string): Promise<SandboxPleaseMachine>;
}

/** The SDK loads only when a SandboxPlease computer is used, never in the default runtime. */
async function nativeSandboxPleaseApi(apiKey: string): Promise<SandboxPleaseApi> {
  const { SandboxPlease } = await import("sandboxplease");
  // The lifecycle owns retries; the SDK's own could run a command twice after a dropped response.
  const client = new SandboxPlease({ apiKey, maxRetries: 0 });
  return {
    create: (params) => client.sandboxes.create(params),
    get: (id) => client.sandboxes.get(id),
  };
}

/**
 * SandboxPlease starts each computer on the provider it routes to. Its computers run commands and
 * hold files; they have no desktop, so screens, takeover and terminals are refused.
 */
export class SandboxPleaseSandboxProvider extends RemoteDesktopSandboxProvider {
  private readonly kill: (id: string) => Promise<boolean>;

  constructor(
    options: {
      apiKey: string;
      sandbox?: string;
      onUnsafeStop?: (providerRef: string) => Promise<void>;
      unreferencedMachines?: UnreferencedMachineRecords;
    },
    load?: () => Promise<SandboxPleaseApi>,
  ) {
    const sdk = sandboxPleaseSdk({
      sandbox: options.sandbox ?? "auto",
      load: load ?? (() => nativeSandboxPleaseApi(options.apiKey)),
      onUnsafeStop: options.onUnsafeStop,
      machines: options.unreferencedMachines,
    });
    super({
      id: "sandboxplease",
      label: "SandboxPlease",
      apiKey: options.apiKey,
      template: SANDBOXPLEASE_TEMPLATE,
      sdk,
      // Commands past their deadline come back as exit 124, never as an error.
      isTimeoutError: () => false,
    });
    this.kill = (id) => sdk.kill(id, { apiKey: options.apiKey });
  }

  override describe() {
    return {
      ...super.describe(),
      capabilities: {
        graphical: false,
        pty: false,
        snapshots: false,
        takeover: false,
        persistentHome: true,
        multiScreen: false,
      },
    };
  }

  /** The workspace folder is made when the computer starts; there is no desktop to install. */
  override async prepare(_computer: ComputerRef, _context: AdapterContext): Promise<void> {}

  override async connectScreen(): Promise<ScreenSession> {
    throw new SandboxPleaseNoScreenError();
  }

  override async connectTerminal(): Promise<never> {
    throw new SandboxPleaseNoScreenError();
  }

  override async setScreenControl(): Promise<void> {
    throw new SandboxPleaseNoScreenError();
  }

  override async sendInput(): Promise<void> {
    throw new SandboxPleaseNoScreenError();
  }

  override async observe(): Promise<never> {
    throw new SandboxPleaseNoScreenError();
  }

  override async act(): Promise<never> {
    throw new SandboxPleaseNoScreenError();
  }

  override async snapshot(): Promise<never> {
    throw new SandboxPleaseNoScreenError();
  }

  /** No screen was ever claimed, so there is none to release. */
  override async releaseScreen(): Promise<void> {}

  /** Killing by id never resumes a paused computer; false means it was already gone. */
  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    await withAbort(this.kill(machine.machineId), signal);
  }
}

function sandboxPleaseSdk(options: {
  sandbox: string;
  load: () => Promise<SandboxPleaseApi>;
  onUnsafeStop?: (providerRef: string) => Promise<void>;
  machines?: UnreferencedMachineRecords;
}): RemoteDesktopSdk {
  let loaded: Promise<SandboxPleaseApi> | undefined;
  const api = () => (loaded ??= options.load());
  const reach = async (id: string) => {
    try {
      return await (await api()).get(id);
    } catch (error) {
      throw translate(error, id);
    }
  };
  const call = async <T>(work: () => Promise<T>, id?: string): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw translate(error, id);
    }
  };
  // A paused sandbox may keep the command that could not be killed, so other instances are fenced
  // off before the pause or a later resume would carry it on.
  const safetyPause = (machine: SandboxPleaseMachine) => async () => {
    let fenceError: unknown;
    try {
      await options.onUnsafeStop?.(machine.id);
    } catch (error) {
      fenceError = error;
    }
    try {
      await machine.pause();
    } catch (error) {
      if (!isSandboxGoneError(translate(error, machine.id))) throw error;
    }
    if (fenceError) throw fenceError;
  };
  const open = async (machine: SandboxPleaseMachine, prepare: boolean) => {
    const status = async () => (await reach(machine.id)).status;
    const desktop = sandboxPleaseDesktop(machine, status, safetyPause(machine));
    if (prepare) {
      const result = await desktop.commands.run(PREPARE_WORKSPACE, { timeoutMs: 60_000 });
      if (result.exitCode !== 0)
        throw new Error(result.stderr.trim() || "could not prepare the SandboxPlease workspace");
    }
    return desktop;
  };
  return {
    create: async (template, createOptions, size = "standard") => {
      let machine: SandboxPleaseMachine;
      try {
        machine = await (await api()).create({
          sandbox: options.sandbox,
          size,
          template,
          timeout: LIFETIME_S,
          // Stopping a computer pauses it, so only providers that can pause are picked. A named
          // provider is kept to rather than replaced by another one.
          provider: { require: ["pause"], allow_fallbacks: options.sandbox === "auto" },
        });
      } catch (error) {
        if (size !== "standard" && errorCode(error) === "no_eligible_provider")
          throw new SandboxSizeUnavailableError("not_offered", { cause: error });
        throw translate(error);
      }
      const created = {
        provider: "sandboxplease",
        machineId: machine.id,
        homeKey: createOptions.metadata.botId,
      };
      await recordUnreferencedMachine(options.machines, created);
      try {
        return await open(machine, true);
      } catch (error) {
        // Nothing has the new computer's reference yet, so nothing else would delete it.
        await deleteUnreferencedMachine(options.machines, created, () => machine.kill());
        throw error;
      }
    },
    connect: async (id) => {
      const machine = await reach(id);
      if (machine.status === "killed") throw gone(id);
      if (machine.status === "paused") await call(() => machine.resume(), id);
      return open(machine, false);
    },
    connectRunning: async (id) => {
      const machine = await reach(id);
      if (machine.status === "killed") throw gone(id);
      if (machine.status !== "running") throw notRunning(id);
      return open(machine, false);
    },
    isRunning: async (id) => (await reach(id)).status === "running",
    pause: async (id) => {
      let machine: SandboxPleaseMachine;
      try {
        machine = await reach(id);
      } catch (error) {
        if (isSandboxNotFoundError(error)) return;
        throw error;
      }
      if (machine.status !== "running") return;
      await call(() => machine.pause(), id);
    },
    kill: async (id) => {
      let machine: SandboxPleaseMachine;
      try {
        machine = await reach(id);
      } catch (error) {
        if (isSandboxNotFoundError(error)) return false;
        throw error;
      }
      if (machine.status === "killed") return false;
      await call(() => machine.kill(), id);
      return true;
    },
  };
}

function sandboxPleaseDesktop(
  machine: SandboxPleaseMachine,
  status: () => Promise<SandboxPleaseMachine["status"]>,
  pause: () => Promise<void>,
): RemoteDesktop {
  const run = (command: string, options: CommandStartOpts = {}) =>
    runCommand(machine, command, options, pause);
  return {
    sandboxId: machine.id,
    readSize: async () =>
      ComputerSizeSchema.options.find((size) => size === machine.size.name) as
        | ComputerSize
        | undefined,
    getHost: () => {
      throw new SandboxPleaseNoScreenError();
    },
    // SandboxPlease has no deadline to move here; this only proves the computer still runs.
    setTimeout: async () => {
      let current: SandboxPleaseMachine["status"];
      try {
        current = await status();
      } catch (error) {
        // The caller drops this handle on any throw. A rate limit says nothing about the computer.
        if (error instanceof SandboxRateLimitError) return;
        throw error;
      }
      if (current !== "running") throw notRunning(machine.id);
    },
    commands: { run },
    files: {
      makeDir: async (path) => {
        const result = await run(`mkdir -p -- ${shellQuote(path)}`);
        if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `cannot create ${path}`);
        return true;
      },
      list: (path, options) => listRemoteEntries((command) => run(command, options), path),
      getInfo: (path, options) => remoteEntryInfo((command) => run(command, options), path),
      read: async (path, options) => {
        options.signal?.throwIfAborted();
        if (options.maxBytes !== undefined) {
          return readAtMost(run, path, options.maxBytes, options.signal);
        }
        let content: Uint8Array;
        try {
          content = await machine.files.readBytes(path);
        } catch (error) {
          throw translate(error);
        }
        options.signal?.throwIfAborted();
        return content;
      },
      write: async (files, options) => {
        for (let index = 0; index < files.length; index += FILE_CONCURRENCY) {
          options.signal?.throwIfAborted();
          await Promise.all(
            files.slice(index, index + FILE_CONCURRENCY).map(async (file) => {
              try {
                await machine.files.write(file.path, new Uint8Array(file.data));
              } catch (error) {
                throw translate(error);
              }
            }),
          );
        }
      },
    },
  };
}

/** The files API always sends the whole file, so a limited read goes through `head` instead. */
async function readAtMost(
  run: (command: string, options: CommandStartOpts) => Promise<CommandResult>,
  path: string,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("invalid file size limit");
  const result = await run(
    `set -o pipefail; head -c ${maxBytes + 1} -- ${shellQuote(path)} | base64 -w 0`,
    { signal },
  );
  signal?.throwIfAborted();
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `cannot read ${path}`);
  const content = Buffer.from(result.stdout, "base64");
  return new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
}

const ABORTED: CommandResult = { exitCode: 130, stdout: "", stderr: "command aborted\n" };

/**
 * Runs the command under `timeout` in the background of a shell that records its process, so an
 * abort can stop it: the exec API itself cannot cancel a command once it started. Whichever of
 * this and the stop script makes `claim` first decides whether the command may start at all.
 */
function wrapCommand(command: string, claim: string, timeoutMs: number): string {
  return [
    `mkdir ${claim} 2>/dev/null || exit 130`,
    `timeout -k ${KILL_AFTER_S} ${Math.ceil(timeoutMs / 1000)} bash -c ${shellQuote(command)} &`,
    `echo $! > ${claim}/pid.tmp && mv ${claim}/pid.tmp ${claim}/pid`,
    "wait $!",
    "status=$?",
    `rm -rf ${claim}`,
    'exit "$status"',
  ].join("\n");
}

/**
 * Exits 0 only when the command never started, already ended, or exited after SIGTERM; any other
 * exit means it may still be running.
 */
function stopCommand(claim: string): string {
  return [
    `mkdir ${claim} 2>/dev/null && exit 0`,
    `for _ in 1 2 3 4 5 6 7 8 9 10; do { [ -f ${claim}/pid ] || [ ! -d ${claim} ]; } && break; sleep 0.2; done`,
    `[ -d ${claim} ] || exit 0`,
    `[ -f ${claim}/pid ] || exit 3`,
    `pid="$(cat ${claim}/pid)"`,
    'kill -TERM "$pid" 2>/dev/null',
    `for _ in $(seq ${(KILL_AFTER_S + 2) * 5}); do kill -0 "$pid" 2>/dev/null || exit 0; sleep 0.2; done`,
    "exit 4",
  ].join("\n");
}

/** A non-zero exit, a deadline, or an abort is a result; only transport failures throw. */
async function runCommand(
  machine: SandboxPleaseMachine,
  command: string,
  options: CommandStartOpts,
  pause: () => Promise<void>,
): Promise<CommandResult> {
  const { signal, cwd, envs, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  // Nothing was started, so there is no remote process to stop.
  if (signal?.aborted) return ABORTED;
  const claim = `/tmp/rakazo-command-${randomUUID()}`;
  const execution = machine
    .exec(wrapCommand(command, claim, timeoutMs), {
      ...(cwd ? { cwd } : {}),
      ...(envs ? { env: envs } : {}),
      timeout: Math.ceil(timeoutMs / 1000) + KILL_AFTER_S + EXEC_GRACE_S,
    })
    .then(
      (result) => commandResult(result, timeoutMs),
      (error: unknown) => {
        throw translate(error);
      },
    );
  if (!signal) return execution;
  let onAbort!: () => void;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const finished = await Promise.race([execution, aborted]);
    if (finished) return finished;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  void bestEffort("finish an aborted SandboxPlease command", execution);
  let stopped: SandboxPleaseExecResult;
  try {
    stopped = await machine.exec(stopCommand(claim), { timeout: 30 });
  } catch (error) {
    const translated = translate(error);
    // A deleted computer is not still running the command.
    if (isSandboxGoneError(translated)) throw translated;
    return pauseAfterUnsafeCommand("SandboxPlease", pause, error);
  }
  if (stopped.exitCode !== 0) {
    const cause = new Error(
      `could not confirm the aborted command stopped (exit ${stopped.exitCode})`,
    );
    return pauseAfterUnsafeCommand("SandboxPlease", pause, cause);
  }
  return ABORTED;
}

function commandResult(result: SandboxPleaseExecResult, timeoutMs: number): CommandResult {
  if (result.exitCode !== 124) return result;
  const message = `command timed out after ${timeoutMs} ms\n`;
  return { exitCode: 124, stdout: result.stdout, stderr: message, error: message };
}

function errorCode(error: unknown): unknown {
  return error instanceof Error ? (error as { code?: unknown }).code : undefined;
}

function gone(id: string, cause?: unknown): Error {
  return sandboxNotFoundError(`SandboxPlease sandbox ${id} not found`, { cause });
}

/** Named so the shared provider resumes the computer and asks the caller to try again. */
function notRunning(id: string, cause?: unknown): Error {
  const error = new Error(`SandboxPlease sandbox ${id} is paused`, { cause });
  error.name = "SandboxNotRunningError";
  return error;
}

/**
 * The SDK loads lazily, so its errors are matched by status and code. A 404 means the computer is
 * gone only when `id` names the computer the call was about: a missing file answers 404 too.
 */
function translate(error: unknown, id?: string): unknown {
  if (!(error instanceof Error)) return error;
  const { status, retryAfter } = error as { status?: unknown; retryAfter?: unknown };
  const code = errorCode(error);
  if (status === 429)
    return new SandboxRateLimitError({
      cause: error,
      ...(typeof retryAfter === "number" && { retryAfterMs: retryAfter * 1000 }),
    });
  if (code === "sandbox_ended" || (id && status === 404)) return gone(id ?? "", error);
  if (code === "sandbox_paused") return notRunning(id ?? "", error);
  if (status === 401 || status === 402 || status === 403)
    return new SandboxProviderAccountError({ cause: error });
  if (status === 0) return new SandboxUnresponsiveError(error.message, { cause: error });
  return error;
}
