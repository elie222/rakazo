import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { UnreferencedMachine, UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import { SandboxFileTooLargeError } from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { pollUntil, retry } from "@rakazo/core";
import { encodeTarEntry } from "../../../computers/sandbox/exec-computer.js";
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
  computerGoneError,
  isSandboxNotFoundError,
  SandboxPausedError,
} from "../../../computers/sandbox/sandbox-errors.js";
import { shellQuote } from "../../../computers/screens/computer-support.js";
import type { PcplaceFetch, PcplaceView } from "./pcplace-api.js";
import { PC_FAILED, PC_PAUSED, PC_RUNNING, PcplaceApi } from "./pcplace-api.js";
import { runPcplaceCommand } from "./pcplace-commands.js";

/** PC Place sizes by memory; each has half as many vCPUs as the plan size names. */
const SIZES: Record<ComputerSize, string> = {
  standard: "8gb",
  large: "16gb",
  xlarge: "32gb",
};
/** A new PC takes about 40 seconds. */
const START_TIMEOUT_MS = 5 * 60_000;
/** A PC still being made refuses to be deleted until it is up. */
const DELETE_TIMEOUT_MS = 5 * 60_000;
const FILE_TIMEOUT_SECONDS = 120;
/** base64 of this fills the exec endpoint's 1 MiB of output. */
const READ_CHUNK_BYTES = 768 * 1024;
/** The first part shares its reply with the file's size. */
const FIRST_CHUNK_BYTES = READ_CHUNK_BYTES - 3 * 1024;
const READS_IN_FLIGHT = 4;
const MAX_READ_BYTES = 1024 ** 3;
/** The files endpoint takes archives of up to 2 GB; batches stay well under it. */
const UPLOAD_BATCH_BYTES = 256 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 1024 ** 3;
const TAR_END = Buffer.alloc(1024);
/** The shared desktop runtime keeps its files under /home/user; point it at the PC's own home. */
const LINK_HOME =
  '[ -e /home/user ] || { sudo -n mkdir -p /home && sudo -n ln -s "$HOME" /home/user; }';

interface PcplaceSandboxOptions {
  apiKey: string;
  unreferencedMachines?: UnreferencedMachineRecords;
}

/** PC Place runs the VM; the shared Linux runtime owns each bot's desktop. */
export class PcplaceSandboxProvider extends RemoteDesktopSandboxProvider {
  private readonly api: PcplaceApi;

  constructor(options: PcplaceSandboxOptions, fetchImpl?: PcplaceFetch) {
    const api = new PcplaceApi(options.apiKey, fetchImpl);
    super({
      id: "pcplace",
      label: "PC Place",
      apiKey: options.apiKey,
      template: "ubuntu",
      sdk: pcplaceSdk(api, options.unreferencedMachines),
      // A command past its deadline comes back as exit 124, never as an error.
      isTimeoutError: () => false,
    });
    this.api = api;
  }

  /** Deleting by name never resumes a paused PC; a missing one is already gone. */
  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    await deleteWhenMade(this.api, machine.machineId, signal);
  }
}

function pcplaceSdk(api: PcplaceApi, machines?: UnreferencedMachineRecords): RemoteDesktopSdk {
  return {
    create: async (_template, options, size) => {
      const name = `rakazo-${randomUUID().slice(0, 8)}`;
      await api.create(name, SIZES[size ?? "standard"]);
      const created = { provider: "pcplace", machineId: name, homeKey: options.metadata.botId };
      await recordUnreferencedMachine(machines, created);
      try {
        return await ready(api, await untilRunning(api, name));
      } catch (error) {
        // Nothing has the new computer's reference yet, so nothing else would delete it.
        await deleteUnreferencedMachine(machines, created, (signal) =>
          deleteWhenMade(api, name, signal),
        );
        throw error;
      }
    },
    connect: async (id) => {
      const view = await api.get(id);
      if (view.state === PC_FAILED) throw computerGoneError("PC Place", id);
      if (view.state === PC_PAUSED) await api.start(id);
      return ready(api, await untilRunning(api, id));
    },
    connectRunning: async (id) => {
      const view = await api.get(id);
      if (view.state === PC_PAUSED)
        throw new SandboxPausedError("PC Place computer is paused; start it before using it");
      if (view.state !== PC_RUNNING) throw notRunning(view.state);
      return desktop(api, view);
    },
    isRunning: async (id, { signal }) => (await api.get(id, signal)).state === PC_RUNNING,
    isStopped: async (id, { signal }) => (await api.get(id, signal)).state === PC_PAUSED,
    pause: async (id) => {
      try {
        if ((await api.get(id)).state === PC_PAUSED) return;
        await api.pause(id);
      } catch (error) {
        if (!isSandboxNotFoundError(error)) throw error;
      }
    },
    kill: (id) => deleteWhenMade(api, id),
  };
}

/** Deletes the PC, waiting out one still being made; false when it was already gone. */
async function deleteWhenMade(api: PcplaceApi, name: string, signal?: AbortSignal) {
  return retry(() => api.destroy(name, signal), {
    attempts: Math.ceil(DELETE_TIMEOUT_MS / 10_000),
    delayMs: 10_000,
    retryable: (error) => error instanceof Error && error.name === "SandboxNotRunningError",
    signal,
  });
}

async function untilRunning(api: PcplaceApi, name: string): Promise<PcplaceView> {
  return pollUntil(
    async () => {
      const view = await api.get(name);
      if (view.state === PC_FAILED) throw new Error(`PC Place could not make computer ${name}`);
      return view.state === PC_RUNNING ? view : undefined;
    },
    {
      intervalMs: (looks) => Math.min(5_000, 1_000 * looks),
      timeoutMs: START_TIMEOUT_MS,
      waitingFor: "the PC Place computer to start",
    },
  );
}

/** Waits until the PC runs commands and links its home where the desktop runtime expects it. */
async function ready(api: PcplaceApi, view: PcplaceView): Promise<RemoteDesktop> {
  const linked = await api.exec(view.name, { command: LINK_HOME, timeoutSeconds: 60 });
  if (linked.exitCode !== 0)
    throw new Error(linked.stderr.trim() || "could not prepare the PC Place computer's home");
  return desktop(api, view);
}

function notRunning(state: string) {
  const error = new Error(`PC Place computer is ${state}`);
  error.name = "SandboxNotRunningError";
  return error;
}

/** Every port of a PC is served over HTTPS at `<port>-<host>`. */
function hostOf(view: PcplaceView): string {
  if (view.desktop) {
    try {
      return new URL(view.desktop).host;
    } catch {
      // The API's own default below names the same host.
    }
  }
  return `${view.host_name ?? view.name}.on.pc.place`;
}

function desktop(api: PcplaceApi, view: PcplaceView): RemoteDesktop {
  const id = view.name;
  const host = hostOf(view);
  const pause = async () => {
    await api.pause(id);
  };
  const run = (command: string, options: CommandStartOpts = {}) =>
    runPcplaceCommand(api, id, command, options, pause);
  return {
    sandboxId: id,
    readSize: async () => {
      const { size } = await api.get(id);
      return (Object.keys(SIZES) as ComputerSize[]).find((key) => SIZES[key] === size);
    },
    getHost: (port) => `${port}-${host}`,
    // PC Place has no lifetime deadline to move; this only proves the computer still runs.
    setTimeout: async () => {
      const { state } = await api.get(id);
      if (state !== PC_RUNNING) throw notRunning(state);
    },
    commands: { run },
    files: {
      makeDir: async (path) => {
        const result = await run(`mkdir -p -- ${shellQuote(path)}`);
        if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `cannot create ${path}`);
        return true;
      },
      list: (path, { signal }) => listRemoteEntries((command) => run(command, { signal }), path),
      getInfo: (path, { signal }) => remoteEntryInfo((command) => run(command, { signal }), path),
      read: (path, { signal }) => readFile(api, id, path, signal),
      write: (files, { signal }) => writeFiles(api, id, files, signal),
    },
  };
}

async function exactly(
  api: PcplaceApi,
  name: string,
  command: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const result: CommandResult = await api.exec(name, {
    command,
    timeoutSeconds: FILE_TIMEOUT_SECONDS,
    signal,
  });
  if (result.exitCode !== 0)
    throw new Error(result.stderr.trim() || `PC Place file transfer failed (${result.exitCode})`);
  return result.stdout;
}

/**
 * The API returns command output as text, so a file comes back as base64 in parts that each fit
 * one reply: the first call also says how large the file is.
 */
async function readFile(
  api: PcplaceApi,
  name: string,
  path: string,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  const file = shellQuote(path);
  const head = await exactly(
    api,
    name,
    [
      `[ -f ${file} ] || { echo "no such file: "${file} >&2; exit 1; }`,
      `stat -L -c %s -- ${file}`,
      `head -c ${FIRST_CHUNK_BYTES} -- ${file} | base64 -w0`,
    ].join("\n"),
    signal,
  );
  const [sizeLine = "", first = ""] = head.split("\n");
  const size = Number(sizeLine);
  if (!Number.isSafeInteger(size)) throw new Error("PC Place returned no file size");
  if (size > MAX_READ_BYTES) throw new SandboxFileTooLargeError(MAX_READ_BYTES);
  const parts = [whole(first, Math.min(size, FIRST_CHUNK_BYTES))];
  const offsets: number[] = [];
  for (let offset = FIRST_CHUNK_BYTES; offset < size; offset += READ_CHUNK_BYTES)
    offsets.push(offset);
  for (let index = 0; index < offsets.length; index += READS_IN_FLIGHT) {
    const batch = await Promise.all(
      offsets.slice(index, index + READS_IN_FLIGHT).map(async (offset) => {
        const chunk = await exactly(
          api,
          name,
          `tail -c +${offset + 1} -- ${file} | head -c ${READ_CHUNK_BYTES} | base64 -w0`,
          signal,
        );
        return whole(chunk, Math.min(READ_CHUNK_BYTES, size - offset));
      }),
    );
    parts.push(...batch);
  }
  return new Uint8Array(Buffer.concat(parts));
}

/** A part of a file read, which must be as long as asked: a file that changed mid-read is not. */
function whole(base64: string, bytes: number): Buffer {
  const part = Buffer.from(base64, "base64");
  if (part.byteLength !== bytes) throw new Error("PC Place file changed while it was read");
  return part;
}

/**
 * Archives of the batch's files, unpacked as the PC's user from the deepest folder they share:
 * tar will not write through a symbolic link, and /home/user is one on these computers.
 */
async function writeFiles(
  api: PcplaceApi,
  name: string,
  files: Array<{ path: string; data: ArrayBuffer }>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const root = sharedFolder(files.map((file) => file.path));
  let batch: Buffer[] = [];
  let batchBytes = 0;
  const send = async () => {
    if (!batch.length) return;
    await api.upload(name, root, Buffer.concat([...batch, TAR_END]), signal);
    batch = [];
    batchBytes = 0;
  };
  for (const file of files) {
    if (file.data.byteLength > MAX_UPLOAD_BYTES)
      throw new SandboxFileTooLargeError(MAX_UPLOAD_BYTES);
    const entry = Buffer.concat([
      ...encodeTarEntry(posix.relative(root, file.path), new Uint8Array(file.data)),
    ]);
    if (batchBytes + entry.byteLength > UPLOAD_BATCH_BYTES) await send();
    batch.push(entry);
    batchBytes += entry.byteLength;
  }
  await send();
}

/** The deepest folder that holds every one of these absolute paths. */
function sharedFolder(paths: string[]): string {
  const folders = paths.map((file) => posix.dirname(posix.resolve("/", file)).split("/"));
  const shared: string[] = [];
  for (let depth = 0; folders.every((parts) => depth < parts.length); depth++) {
    const part = folders[0]![depth]!;
    if (!folders.every((parts) => parts[depth] === part)) break;
    shared.push(part);
  }
  return shared.join("/") || "/";
}
