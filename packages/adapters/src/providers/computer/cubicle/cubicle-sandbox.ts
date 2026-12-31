import { randomUUID } from "node:crypto";
import type { BoxInfo, BoxRef, BoxSize, Command, Cubicle, FileInfo } from "@cubicle-hq/sdk";
import type { UnreferencedMachine, UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import {
  SandboxCwdMissingError,
  SandboxProviderAccountError,
  SandboxRateLimitError,
  SandboxSizeUnavailableError,
  SandboxUnavailableError,
  SandboxUnresponsiveError,
} from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { ComputerSizeSchema } from "@rakazo/contracts";
import { deadlineSignal, retry, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type {
  CommandResult,
  CommandStartOpts,
  RemoteDesktop,
  RemoteDesktopSdk,
} from "../../../computers/sandbox/remote-desktop-sandbox.js";
import { RemoteDesktopSandboxProvider } from "../../../computers/sandbox/remote-desktop-sandbox.js";
import {
  deleteUnreferencedMachine,
  recordUnreferencedMachine,
} from "../../../computers/sandbox/sandbox-cleanup.js";
import {
  isSandboxGoneError,
  isSandboxNotFoundError,
  pauseAfterUnsafeCommand,
  SandboxPausedError,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";
import { shellQuote } from "../../../computers/screens/computer-support.js";

/** Cubicle's stock desktop image, with Chromium; the shared prepare step installs the rest. */
const COMPUTER_IMAGE = "debian-desktop";
/** The desktop gateway serves every screen and terminal on this port. */
const SCREEN_PORT = 6100;
/**
 * Rakazo pauses idle computers itself, well before this. Cubicle does it only when Rakazo is no
 * longer there to, so a forgotten computer does not bill forever.
 */
const ABANDONED_IDLE_SECONDS = 3 * 60 * 60;
/** Cubicle carries out at most 8 transfers per computer at once; another process may use some. */
const FILE_CONCURRENCY = 4;
/**
 * Cubicle accepts 64 KiB of JSON per command, up to 128 env vars, and 32 KiB per env value.
 * Any command that would exceed those limits is sent as a file instead.
 */
const MAX_COMMAND_BYTES = 60_000;
const MAX_ENV_VALUE_LENGTH = 32_768;
const MAX_ENV_VARS = 128;
/** Time for a command to be queued and to report its end, on top of its own deadline. */
const COMMAND_MARGIN_MS = 2 * 60_000;
/** Backoff across brief API/node restarts before escalating an unconfirmed command to a safety stop. */
const RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000] as const;
const START_RETRY_ATTEMPTS = 17;
const STOP_CONFIRM_ATTEMPTS = 13;
const STOP_CONFIRM_WAIT_MS = 15_000;
const WORKSPACE = "/home/user/rakazo-home";
/** The shared desktop runtime keeps its files under /home/user; point it at the persistent home. */
const LINK_HOME =
  '[ -e /home/user ] || { sudo -n mkdir -p /home && sudo -n ln -s "$HOME" /home/user; }';
/** Cubicle keeps a command's arguments for days but not its environment, so the text goes there. */
const RUN_FROM_ENV = 'c=$RAKAZO_COMMAND; unset RAKAZO_COMMAND; eval "$c"';
const RUN_FROM_FILE = 'c=$(cat -- "$0") && rm -f -- "$0" && eval "$c"';

const BOX_SIZES: Record<ComputerSize, BoxSize> = {
  standard: "default",
  large: "large",
  xlarge: "xlarge",
};
/** Smallest first. A disk grows with its computer's size and never shrinks. */
const SIZE_ORDER: BoxSize[] = ["small", "default", "large", "xlarge"];
/** Not running, with the disk kept; an explicit start recovers a failed computer too. */
const STOPPED = new Set<BoxInfo["state"]>(["paused", "pausing", "failed"]);

type Boxes = Cubicle["boxes"];

/** The SDK loads only when a Cubicle computer is used, never in the default runtime. */
async function loadCubicle(apiKey: string): Promise<Cubicle> {
  const { Cubicle } = await import("@cubicle-hq/sdk");
  return new Cubicle({ apiKey });
}

export class CubicleSandboxProvider extends RemoteDesktopSandboxProvider {
  private readonly api: () => Promise<Boxes>;

  constructor(
    options: {
      apiKey: string;
      onUnsafeStop?: (providerRef: string) => Promise<void>;
      unreferencedMachines?: UnreferencedMachineRecords;
    },
    load: () => Promise<Cubicle> = () => loadCubicle(options.apiKey),
  ) {
    const api = lazyBoxes(load);
    super({
      id: "cubicle",
      label: "Cubicle",
      apiKey: options.apiKey,
      template: COMPUTER_IMAGE,
      sdk: cubicleSdk(api, options.onUnsafeStop, options.unreferencedMachines),
      // Commands past their deadline come back as exit 124, never as an error.
      isTimeoutError: () => false,
      pageBrowser: true,
    });
    this.api = api;
  }

  /** Deletes by id, which never resumes a paused computer. */
  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    const box = (await this.api()).ref(machine.machineId);
    await withAbort(deleteBox(box, { signal }), signal);
  }
}

function lazyBoxes(load: () => Promise<Cubicle>): () => Promise<Boxes> {
  let loaded: Promise<Cubicle> | undefined;
  return async () => {
    loaded ??= load().catch((error: unknown) => {
      loaded = undefined;
      throw error;
    });
    return (await loaded).boxes;
  };
}

function cubicleSdk(
  api: () => Promise<Boxes>,
  onUnsafeStop?: (providerRef: string) => Promise<void>,
  machines?: UnreferencedMachineRecords,
): RemoteDesktopSdk {
  // A pause ends the command's record, not its process, which would go on after a resume. Other
  // instances are fenced off first, and the computer is shut down instead of suspended.
  const safetyStop = async (box: BoxRef) => {
    let fenceError: unknown;
    try {
      await onUnsafeStop?.(box.ref);
    } catch (error) {
      fenceError = error;
    }
    try {
      await box.pause({ includeMemory: false });
    } catch (error) {
      if (!isSandboxGoneError(translate(error, box.ref))) throw error;
    }
    // After the shutdown, which must not wait: a request to a public address would start it again.
    await closePreview(box);
    if (fenceError) throw fenceError;
  };
  const open = (box: BoxRef, setup: boolean) => openDesktop(box, setup, () => safetyStop(box));
  return {
    create: async (image, options, size) => {
      const boxes = await api();
      let id: string;
      try {
        // Answered before the computer is ready, so its id is recorded even if starting it fails.
        const createdBox = await boxes.create(
          {
            baseImage: image as BoxInfo["baseImage"],
            labels: options.metadata,
            size: BOX_SIZES[size ?? "standard"],
            pauseOnIdleSeconds: ABANDONED_IDLE_SECONDS,
          },
          { wait: false },
        );
        id = createdBox.id;
      } catch (error) {
        throw translate(error);
      }
      const box = boxes.ref(id);
      const created = { provider: "cubicle", machineId: id, homeKey: options.metadata.botId };
      await recordUnreferencedMachine(machines, created);
      try {
        await translated(id, box.waitUntilReady());
        return await open(box, true);
      } catch (error) {
        await deleteUnreferencedMachine(machines, created, (signal, timeoutMs) =>
          deleteBox(box, { signal, timeoutMs }),
        );
        throw error;
      }
    },
    resize: async (id, size) => {
      const box = (await api()).ref(id);
      const info = await readBox(box);
      const want = BOX_SIZES[size];
      if (!STOPPED.has(info.state) || info.size === want) return;
      if (SIZE_ORDER.indexOf(want) < SIZE_ORDER.indexOf(info.size))
        throw new SandboxSizeUnavailableError("too_small");
      try {
        await box.resize(want);
      } catch (error) {
        // No room for the larger size where its disk is; it can still start at the size it has.
        if (errorCode(error) === "capacity")
          throw new SandboxSizeUnavailableError("not_offered", { cause: error });
        throw translate(error, id);
      }
    },
    connect: async (id) => {
      const box = (await api()).ref(id);
      await translated(id, startBox(box));
      return open(box, true);
    },
    connectRunning: async (id) => {
      const box = (await api()).ref(id);
      const { state } = await readBox(box);
      assertRunning(state);
      return open(box, false);
    },
    // Not while it is still pausing: until that ends it bills, and it can go back to running.
    isStopped: async (id, { signal }) => {
      const { state } = await readBox((await api()).ref(id), signal);
      return state === "paused" || state === "failed";
    },
    isRunning: async (id, { signal }) =>
      (await readBox((await api()).ref(id), signal)).state === "running",
    pause: async (id) => {
      const box = (await api()).ref(id);
      try {
        const { state } = await readBox(box);
        // A request to a public address starts a paused computer, so close it even when Cubicle
        // paused the computer itself. Private keeps the address for the next start.
        await closePreview(box);
        if (state === "paused" || state === "failed") return;
        try {
          await box.pause();
        } catch (error) {
          // A computer that is starting or already pausing without memory cannot save RAM.
          if ((error as CubicleFailure).reason !== "box_not_running") throw translate(error, id);
          await translated(id, box.pause({ includeMemory: false }));
        }
      } catch (error) {
        if (!isSandboxNotFoundError(error)) throw error;
      }
    },
    kill: async (id) => deleteBox((await api()).ref(id)),
  };
}

function assertRunning(state: BoxInfo["state"]): void {
  if (STOPPED.has(state))
    throw new SandboxPausedError("Cubicle computer is paused; start it before using it");
  if (state !== "running") throw new Error(`Cubicle computer is ${state}`);
}

function closePreview(box: BoxRef): Promise<unknown> {
  return bestEffort(
    "close the computer's public address",
    box.previews.update(SCREEN_PORT, { public: false }),
  );
}

/** Starts a computer, from its disk alone when its saved memory can no longer be resumed. */
async function startBox(box: BoxRef): Promise<void> {
  try {
    await box.start();
  } catch (error) {
    if (errorCode(error) !== "box_failed") throw error;
    await box.restart();
  }
}

/** False when the computer was already gone. */
async function deleteBox(
  box: BoxRef,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<boolean> {
  const deadline = options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : undefined;
  let accepted = false;
  try {
    try {
      await box.delete({ ...options, wait: false });
      accepted = true;
    } catch (error) {
      const { reason } = error as CubicleFailure;
      if (reason !== "in_use" && reason !== "box_busy") throw error;
      // Another computer is still being copied from this one. Shut it down meanwhile, so it stops
      // billing; the delete below waits for the copy.
      await bestEffort(
        "shut down a computer that cannot be deleted yet",
        box.pause({ includeMemory: false, wait: false, signal: options.signal }),
      );
    }
    await box.delete(
      deadline === undefined
        ? options
        : { ...options, timeoutMs: Math.max(0, deadline - Date.now()) },
    );
    return true;
  } catch (error) {
    const failure = translate(error, box.ref);
    if (isSandboxNotFoundError(failure)) return accepted;
    throw failure;
  }
}

async function readBox(box: BoxRef, signal?: AbortSignal): Promise<BoxInfo> {
  const info = await translated(box.ref, box.info({ signal }));
  // A deleted computer can still be read until its disk is removed.
  if (info.state === "deleting") throw goneError(box.ref);
  return info;
}

/** Ensures port 6100 is publicly reachable; avoids rotating or re-opening over a concurrent pause. */
async function previewUrl(box: BoxRef, setup: boolean): Promise<string> {
  if (setup)
    return (await translated(box.ref, box.previews.create(SCREEN_PORT, { public: true }))).url;
  const existing = (await translated(box.ref, box.previews.list())).find(
    (preview) => preview.port === SCREEN_PORT,
  );
  if (existing?.public) return existing.url;
  assertRunning((await readBox(box)).state);
  const opened = existing
    ? await translated(box.ref, box.previews.update(SCREEN_PORT, { public: true }))
    : await translated(box.ref, box.previews.create(SCREEN_PORT, { public: true }));
  return opened.url;
}

const toEntry = (info: FileInfo) => ({
  name: info.name,
  type: info.type,
  size: info.size,
  mode: Number.parseInt(info.mode, 8),
});

/** Publishes the desktop gateway, and on a new or resumed computer links its home. */
async function openDesktop(
  box: BoxRef,
  setup: boolean,
  stop: () => Promise<void>,
): Promise<RemoteDesktop> {
  if (setup) await checked(box, LINK_HOME, stop);
  const { host } = new URL(await previewUrl(box, setup));
  const run = (command: string, options: CommandStartOpts) =>
    runCommand(box, command, options, stop);
  return {
    sandboxId: box.ref,
    readSize: async () => {
      const { size } = await readBox(box);
      return ComputerSizeSchema.options.find((option) => BOX_SIZES[option] === size);
    },
    getHost: (port) => {
      if (port !== SCREEN_PORT)
        throw new Error(`Cubicle computer publishes port ${SCREEN_PORT} only`);
      return host;
    },
    // Cubicle has no lifetime deadline to move, so check that the computer is running.
    setTimeout: async () => {
      let state: BoxInfo["state"];
      try {
        ({ state } = await readBox(box));
      } catch (error) {
        // Throwing would make the shared provider drop a handle that may still be good.
        if (error instanceof SandboxRateLimitError) return;
        throw error;
      }
      if (state !== "running") throw notRunningError(`Cubicle computer is ${state}`);
    },
    commands: { run },
    files: {
      makeDir: async (path) => {
        await checked(box, `mkdir -p -- ${shellQuote(path)}`, stop);
        return true;
      },
      list: async (path, { signal }) => {
        try {
          const entries = [];
          for await (const info of box.files.list(path, { signal })) entries.push(toEntry(info));
          return entries;
        } catch (error) {
          throw translate(error, box.ref);
        }
      },
      getInfo: async (path, { signal }) =>
        toEntry(await translated(box.ref, box.files.getInfo(path, { signal }))),
      read: (path, { signal }) =>
        translated(box.ref, box.files.read(path, { format: "bytes", signal })),
      write: async (files, { signal }) => {
        for (let index = 0; index < files.length; index += FILE_CONCURRENCY) {
          // Settled, not raced: after a failure no other file is still being written.
          const written = await Promise.allSettled(
            files
              .slice(index, index + FILE_CONCURRENCY)
              .map((file) =>
                translated(box.ref, box.files.write(file.path, file.data, { signal })),
              ),
          );
          const failed = written.find((result) => result.status === "rejected");
          if (failed) throw failed.reason;
        }
      },
    },
  };
}

async function checked(box: BoxRef, command: string, stop: () => Promise<void>): Promise<void> {
  const result = await runCommand(box, command, { timeoutMs: 60_000 }, stop);
  if (result.exitCode !== 0)
    throw new Error(result.stderr.trim() || `Cubicle command failed: exit ${result.exitCode}`);
}

/** Keeps what the command printed before it was aborted. */
function aborted(stdout = "", stderr = ""): CommandResult {
  return { exitCode: 130, stdout, stderr: `${stderr}command aborted\n` };
}

/** A non-zero exit, a deadline, or an abort is a result; only transport failures throw. */
async function runCommand(
  box: BoxRef,
  command: string,
  options: CommandStartOpts,
  stop: () => Promise<void>,
): Promise<CommandResult> {
  const { signal, timeoutMs = 60_000, cwd } = options;
  // Nothing was started, so there is no remote process to stop.
  if (signal?.aborted) return aborted();
  let request: { argv: string[]; env: Record<string, string>; script?: string };
  try {
    request = await commandRequest(box, command, options);
  } catch (error) {
    if (signal?.aborted) return aborted();
    throw error;
  }
  const removeScript = () =>
    request.script
      ? bestEffort("remove temporary command script", box.files.remove(request.script))
      : undefined;
  let started: Command;
  try {
    started = await startCommand(box, request.argv, {
      ...(cwd && { cwd }),
      env: request.env,
      timeoutSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
    });
  } catch (error) {
    if (!mayHaveStarted(error)) {
      await removeScript();
      throw translate(error, box.ref);
    }
    return pauseAfterUnsafeCommand("Cubicle", stop, error);
  }
  const stdout = { text: "" };
  const stderr = { text: "" };
  const waiting = deadlineSignal(timeoutMs + COMMAND_MARGIN_MS, signal);
  let result: CommandResult;
  try {
    const ended = await collectOutput(box, started.id, stdout, stderr, waiting);
    if (ended.startedAt === null) await removeScript();
    result = commandResult(ended, stdout.text, stderr.text, options);
  } catch (error) {
    const failure =
      waiting.aborted && !signal?.aborted
        ? new SandboxUnresponsiveError("Cubicle command did not finish in time", { cause: error })
        : translate(error, box.ref);
    // A deleted computer runs nothing. After anything else the command may still be running.
    if (isSandboxGoneError(failure)) throw failure;
    let ended: Command;
    try {
      ended = await confirmCancelled(box, started.id);
    } catch (cause) {
      const translatedCause = translate(cause, box.ref);
      if (isSandboxGoneError(translatedCause)) throw translatedCause;
      return pauseAfterUnsafeCommand("Cubicle", stop, cause);
    }
    if (ended.startedAt === null) await removeScript();
    if (signal?.aborted) return aborted(stdout.text, stderr.text);
    throw failure;
  }
  // Cubicle's own answer when a command cannot start, which a command can give too.
  if (
    cwd &&
    result.exitCode === 127 &&
    ["", "command not found\n"].includes(result.stdout + result.stderr)
  ) {
    const folder = await runCommand(box, `[ -d ${shellQuote(cwd)} ]`, { signal }, stop);
    if (folder.exitCode === 1) {
      await removeScript();
      throw new SandboxCwdMissingError(WORKSPACE);
    }
  }
  return result;
}

/** Retries ambiguous start failures with one idempotency key to ride out brief API restarts. */
function startCommand(
  box: BoxRef,
  argv: string[],
  options: { cwd?: string; env: Record<string, string>; timeoutSeconds: number },
): Promise<Command> {
  const idempotencyKey = randomUUID();
  return retry(
    // The caller's signal is not passed: aborting the start can leave a command and no id.
    () => box.commands.start(argv, { ...options, idempotencyKey }),
    {
      attempts: START_RETRY_ATTEMPTS,
      delayMs: RETRY_DELAYS_MS,
      retryable: mayHaveStarted,
    },
  );
}

/** Retries cancel and confirmation over a bounded window before triggering a safety stop. */
function confirmCancelled(box: BoxRef, commandId: string): Promise<Command> {
  return retry(
    async () => {
      await box.commands.cancel(commandId);
      return box.commands.wait(commandId, { timeoutMs: STOP_CONFIRM_WAIT_MS });
    },
    {
      attempts: STOP_CONFIRM_ATTEMPTS,
      delayMs: RETRY_DELAYS_MS,
      retryable: (error) => !isSandboxGoneError(translate(error, box.ref)),
    },
  );
}

/** Follows stdout/stderr, falling back to wait + non-followed reads if follow slots are full. */
async function collectOutput(
  box: BoxRef,
  commandId: string,
  stdout: { text: string },
  stderr: { text: string },
  waiting: AbortSignal,
): Promise<Command> {
  const streams = new AbortController();
  const streamSignal = AbortSignal.any([waiting, streams.signal]);
  try {
    // Each stream follows the command and ends with it.
    await Promise.all([
      readInto(stdout, box.commands.stdout(commandId, { signal: streamSignal })),
      readInto(stderr, box.commands.stderr(commandId, { signal: streamSignal })),
    ]);
    return await box.commands.wait(commandId, { signal: waiting });
  } catch (error) {
    streams.abort();
    if (!(translate(error, box.ref) instanceof SandboxRateLimitError)) throw error;
    const ended = await box.commands.wait(commandId, { signal: waiting });
    stdout.text = "";
    stderr.text = "";
    await Promise.all([
      readInto(stdout, box.commands.stdout(commandId, { follow: false, signal: waiting })),
      readInto(stderr, box.commands.stderr(commandId, { follow: false, signal: waiting })),
    ]);
    return ended;
  }
}

/** The command's text travels in its environment, or in a file it removes before it starts. */
async function commandRequest(
  box: BoxRef,
  command: string,
  { cwd, envs, signal }: CommandStartOpts,
): Promise<{ argv: string[]; env: Record<string, string>; script?: string }> {
  const env = { ...envs, RAKAZO_COMMAND: command };
  if (
    command.length <= MAX_ENV_VALUE_LENGTH &&
    !command.includes("\0") &&
    Object.keys(env).length <= MAX_ENV_VARS &&
    Buffer.byteLength(JSON.stringify({ cwd, env })) <= MAX_COMMAND_BYTES
  ) {
    return { argv: ["/bin/bash", "-c", RUN_FROM_ENV], env };
  }
  const script = `/tmp/rakazo-command-${randomUUID()}.sh`;
  await translated(box.ref, box.files.write(script, command, { signal }));
  return { argv: ["/bin/bash", "-c", RUN_FROM_FILE, script], env: { ...envs }, script };
}

/** Cubicle keeps at most 64 MiB of a command's output, so that bounds what is held here. */
async function readInto(
  output: { text: string },
  chunks: AsyncIterable<Uint8Array>,
): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of chunks) output.text += decoder.decode(chunk, { stream: true });
  output.text += decoder.decode();
}

function commandResult(
  command: Command,
  stdout: string,
  stderr: string,
  { timeoutMs = 60_000 }: CommandStartOpts,
): CommandResult {
  if (command.state === "timeout") {
    const message = `command timed out after ${timeoutMs} ms\n`;
    return { exitCode: 124, stdout, stderr: stderr + message, error: message };
  }
  if (command.state !== "complete" || command.exitCode === null)
    throw new Error(`Cubicle command ${command.state}: ${command.failure ?? "no reason given"}`);
  return {
    exitCode: command.exitCode,
    stdout,
    stderr: command.outputTruncated ? `${stderr}output past 64 MiB was dropped\n` : stderr,
  };
}

async function translated<T>(id: string, request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    throw translate(error, id);
  }
}

function goneError(id: string, cause?: unknown): Error {
  return sandboxNotFoundError(`Cubicle sandbox ${id} not found`, { cause });
}

function notRunningError(message: string, cause?: unknown): Error {
  const error = new Error(message, { cause });
  error.name = "SandboxNotRunningError";
  return error;
}

/** The SDK's error fields, read without loading the SDK. */
type CubicleFailure = Error & {
  code?: string;
  status?: number;
  reason?: string;
  detail?: { errno?: unknown };
  retryAfterSeconds?: number;
  box?: { state?: string };
};

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as CubicleFailure).code : undefined;
}

/** No answer, or a server fault, leaves open whether the command started. A refusal does not. */
function mayHaveStarted(error: unknown): boolean {
  if (!(error instanceof Error)) return true;
  const { name, status = 0, code } = error as CubicleFailure;
  if (name === "CubicleApiError" && code === "overloaded") return false;
  return name !== "CubicleApiError" || status >= 500;
}

/**
 * A 404 means the computer is gone only when `id` names the computer the call was about. A file
 * the computer could not reach carries the system's own `errno` instead, and stays a file error.
 */
function translate(error: unknown, id?: string): unknown {
  if (!(error instanceof Error)) return error;
  const {
    name,
    code,
    status = 0,
    reason,
    detail,
    retryAfterSeconds,
    box,
  } = error as CubicleFailure;
  const cause = error;
  switch (name) {
    case "CubicleConnectionError":
      return new SandboxUnresponsiveError("Cubicle could not be reached", { cause });
    case "CubicleTimeoutError":
      return new SandboxUnavailableError({ cause });
    case "CubicleBoxError":
      if (
        id &&
        code === "box_superseded" &&
        (box?.state === "deleting" || error.message.endsWith("was deleted"))
      )
        return goneError(id, cause);
      return code === "box_failed"
        ? new SandboxUnavailableError({ cause })
        : new SandboxUnresponsiveError("Cubicle could not change the computer's state", { cause });
    case "CubicleApiError":
      break;
    default:
      return error;
  }
  if (detail?.errno !== undefined) return error;
  if (status === 429 || code === "quota_exceeded" || code === "blocked") {
    return new SandboxRateLimitError({
      cause,
      ...(retryAfterSeconds !== undefined && { retryAfterMs: retryAfterSeconds * 1000 }),
    });
  }
  if (code === "plan_required") return new SandboxSizeUnavailableError("not_offered", { cause });
  if (status === 401 || status === 402 || status === 403)
    return new SandboxProviderAccountError({ cause });
  if (status === 404 && id) return goneError(id, cause);
  if (reason === "box_not_running")
    return notRunningError("Cubicle computer is not running", cause);
  if (reason === "box_busy" || reason === "retry" || code === "capacity" || code === "overloaded")
    return new SandboxUnavailableError({ cause });
  if (status >= 500) return new SandboxUnresponsiveError("Cubicle failed to answer", { cause });
  return error;
}
