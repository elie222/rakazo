import { createHash, randomUUID } from "node:crypto";
import type { UnreferencedMachine, UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import { SandboxRateLimitError, SandboxSizeUnavailableError } from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { pollUntil, retry } from "@rakazo/core";
import { bestEffort, getLogger } from "@rakazo/logging";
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
import { isSandboxNotFoundError } from "../../../computers/sandbox/sandbox-errors.js";
import { shellQuote } from "../../../computers/screens/computer-support.js";
import type { DigitalOceanFetch } from "./digitalocean-api.js";
import {
  DIGITALOCEAN_MAX_EXEC_SECONDS,
  DigitalOceanApi,
  DigitalOceanApiError,
  SESSION_PAUSED,
  SESSION_READY,
} from "./digitalocean-api.js";

/** DigitalOcean's sizes for the plan sizes it offers. It has none with 8 vCPUs. */
const SIZES: Record<ComputerSize, string | undefined> = {
  standard: "mars-4vcpu-8gb",
  large: undefined,
  xlarge: "mars-16vcpu-32gb",
};
/** New DigitalOcean accounts are refused larger sizes until their tier rises. */
const TIER_FALLBACK_SIZE = "mars-2vcpu-4gb";
/** A session reports this while it runs with no agent attached, as a plain sandbox does. */
const RUNNING = new Set([SESSION_READY, "SESSION_STATUS_DETACHED"]);
const START_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const FILE_TIMEOUT_MS = 15 * 60_000;
const MAX_COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 ** 3;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Each stdin chunk travels base64 inside one JSON request, which DigitalOcean caps at 1 MiB. */
const STDIN_CHUNK_BYTES = 512 * 1024;
const TAR_END = Buffer.alloc(1024);

export interface DigitalOceanSandboxOptions {
  token: string;
  unreferencedMachines?: UnreferencedMachineRecords;
}

/** DigitalOcean Harness Runtime runs the VM; the shared Linux runtime owns each bot's desktop. */
export class DigitalOceanSandboxProvider extends RemoteDesktopSandboxProvider {
  private readonly api: DigitalOceanApi;

  constructor(options: DigitalOceanSandboxOptions, fetchImpl?: DigitalOceanFetch) {
    const api = new DigitalOceanApi(options.token, fetchImpl);
    super({
      id: "digitalocean",
      label: "DigitalOcean",
      apiKey: options.token,
      template: "sandbox",
      sdk: digitalOceanSdk(api, options.unreferencedMachines),
      // A command past its deadline comes back as exit 124, never as an error.
      isTimeoutError: () => false,
      installsBrowser: true,
    });
    this.api = api;
  }

  /** Destroying by id never resumes a paused sandbox; a missing one is already gone. */
  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    await this.api.destroy(machine.machineId, signal);
  }
}

export function digitalOceanSdk(
  api: DigitalOceanApi,
  machines?: UnreferencedMachineRecords,
): RemoteDesktopSdk {
  return {
    create: async (_template, options, size) => {
      const session = await startSession(api, size);
      const created = {
        provider: "digitalocean",
        machineId: session.session_id,
        homeKey: options.metadata.botId,
      };
      await recordUnreferencedMachine(machines, created);
      try {
        await untilRunning(api, session.session_id);
        return desktop(api, session.session_id);
      } catch (error) {
        // Nothing has the new computer's reference yet, so nothing else would delete it.
        await deleteUnreferencedMachine(machines, created, (signal) =>
          api.destroy(session.session_id, signal),
        );
        throw error;
      }
    },
    connect: async (id) => {
      if ((await api.session(id)).status === SESSION_PAUSED) await api.resume(id);
      await untilRunning(api, id);
      return desktop(api, id);
    },
    connectRunning: async (id) => {
      const { status } = await api.session(id);
      if (!RUNNING.has(status)) throw notRunning(status);
      return desktop(api, id);
    },
    isRunning: async (id, { signal }) => RUNNING.has((await api.session(id, signal)).status),
    pause: async (id) => {
      try {
        if ((await api.session(id)).status === SESSION_PAUSED) return;
        await api.pause(id);
      } catch (error) {
        if (!isSandboxNotFoundError(error)) throw error;
      }
    },
    kill: (id) => api.destroy(id),
  };
}

/**
 * The environment config a computer starts from: a plain sandbox at the plan's size. Configs
 * are immutable, so the name carries a digest of the spec and every server shares each one.
 */
export function environmentConfig(size: ComputerSize | undefined) {
  const sandboxSize = SIZES[size ?? "standard"];
  if (!sandboxSize) throw new SandboxSizeUnavailableError("not_offered");
  return sandboxConfig(sandboxSize);
}

async function startSession(api: DigitalOceanApi, size: ComputerSize | undefined) {
  const start = async ({ name, manifest }: ReturnType<typeof sandboxConfig>) =>
    api.createSession(
      `rakazo-${randomUUID().slice(0, 13)}`,
      await api.ensureConfig(name, manifest),
    );
  const config = environmentConfig(size);
  try {
    return await start(config);
  } catch (error) {
    const fallback = sandboxConfig(TIER_FALLBACK_SIZE);
    const refused = error instanceof DigitalOceanApiError && error.status === 403;
    if (!refused || config.name === fallback.name) throw error;
    getLogger().warn("sandbox.size_refused_by_tier", { provider: "digitalocean", size });
    return start(fallback);
  }
}

function sandboxConfig(sandboxSize: string) {
  // Rakazo's own idle sleep pauses computers: DigitalOcean's would also pause one Rakazo keeps
  // awake, since nothing Rakazo does to keep a computer awake counts as activity there.
  const spec = ["harness: none", `size: ${sandboxSize}`, "keep_warm: true"].join("\n");
  const name = `rakazo-computer-${createHash("sha256").update(spec).digest("hex").slice(0, 16)}`;
  return { name, manifest: `name: ${name}\n${spec}\n` };
}

async function untilRunning(api: DigitalOceanApi, id: string): Promise<void> {
  await pollUntil(
    async () => {
      try {
        return RUNNING.has((await api.session(id)).status);
      } catch (error) {
        // A throttled read says nothing about the computer; the next look asks again.
        if (error instanceof SandboxRateLimitError) return false;
        throw error;
      }
    },
    {
      intervalMs: (looks) => Math.min(5_000, 1_000 * looks),
      timeoutMs: START_TIMEOUT_MS,
      waitingFor: "the DigitalOcean computer to start",
    },
  );
}

function notRunning(status: string) {
  const error = new Error(`DigitalOcean computer is ${status}`);
  error.name = "SandboxNotRunningError";
  return error;
}

export function desktop(api: DigitalOceanApi, id: string): RemoteDesktop {
  const run = (command: string, options: CommandStartOpts = {}) =>
    runCommand(api, id, command, options);
  return {
    sandboxId: id,
    tunnel: api.tunnel(id),
    getHost: () => {
      throw new Error("DigitalOcean computers publish no host; their screens use the tunnel");
    },
    // DigitalOcean has no lifetime deadline to move; this only proves the computer still runs.
    setTimeout: async () => {
      let status: string;
      try {
        status = (await api.session(id)).status;
      } catch (error) {
        // box() drops this handle on any throw. A rate limit says nothing about the computer.
        if (!(error instanceof SandboxRateLimitError)) throw error;
        getLogger().warn("sandbox.status_check_skipped", {
          provider: "digitalocean",
          reason: "rate_limited",
        });
        return;
      }
      if (!RUNNING.has(status)) throw notRunning(status);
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

/**
 * Runs `command` in bash. Its environment travels on stdin rather than in the request's own
 * environment field, which refuses names DigitalOcean reserves and lowercase ones.
 */
async function runCommand(
  api: DigitalOceanApi,
  id: string,
  command: string,
  { cwd, envs, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, signal }: CommandStartOpts,
): Promise<CommandResult> {
  const assignments = Object.entries(envs ?? {})
    .map(([name, value]) => {
      if (!ENV_NAME.test(name)) throw new Error(`Invalid environment variable name: ${name}`);
      return `${name}=${shellQuote(value)}\n`;
    })
    .join("");
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const outcome = await api.exec(id, {
    argv: assignments
      ? ["bash", "-c", 'set -a; . /dev/stdin; set +a; exec bash -c "$1"', "rakazo", command]
      : ["bash", "-c", command],
    ...(assignments && { stdin: Buffer.from(assignments) }),
    ...(cwd && { workdir: cwd }),
    timeoutMs,
    maxOutputBytes: MAX_COMMAND_OUTPUT_BYTES,
    signal,
    onOutput: (stream, data) => (stream === "stdout" ? stdout : stderr).push(data),
  });
  const output = {
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
  };
  if ("exitCode" in outcome) return { ...output, exitCode: outcome.exitCode };
  const message =
    "aborted" in outcome
      ? "command aborted\n"
      : `command timed out after ${Math.min(timeoutMs, DIGITALOCEAN_MAX_EXEC_SECONDS * 1_000)} ms\n`;
  return {
    stdout: output.stdout,
    stderr: `${output.stderr}${message}`,
    exitCode: "aborted" in outcome ? 130 : 124,
    error: message,
  };
}

async function exactly(
  api: DigitalOceanApi,
  id: string,
  argv: string[],
  signal: AbortSignal | undefined,
  stdin?: Uint8Array,
): Promise<Buffer> {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  // A refused call never ran, so a transfer waits out the rate limit and sends it again.
  const outcome = await retry(
    () =>
      api.exec(id, {
        argv,
        ...(stdin && { stdin }),
        timeoutMs: FILE_TIMEOUT_MS,
        maxOutputBytes: MAX_FILE_BYTES,
        signal,
        onOutput: (stream, data) => (stream === "stdout" ? stdout : stderr).push(data),
      }),
    { attempts: 5, retryable: (error) => error instanceof SandboxRateLimitError, signal },
  );
  signal?.throwIfAborted();
  if (!("exitCode" in outcome) || outcome.exitCode !== 0) {
    const detail = Buffer.concat(stderr).toString("utf8").trim();
    throw new Error(detail || `DigitalOcean file transfer failed: ${argv[0]}`);
  }
  return Buffer.concat(stdout);
}

async function readFile(
  api: DigitalOceanApi,
  id: string,
  path: string,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  return new Uint8Array(await exactly(api, id, ["cat", "--", path], signal));
}

/** One tar for the whole batch, sent in stdin-sized chunks and unpacked in place. */
async function writeFiles(
  api: DigitalOceanApi,
  id: string,
  files: Array<{ path: string; data: ArrayBuffer }>,
  signal: AbortSignal | undefined,
): Promise<void> {
  const archive = Buffer.concat([
    ...files.flatMap((file) => [
      ...encodeTarEntry(file.path.replace(/^\/+/, ""), new Uint8Array(file.data)),
    ]),
    TAR_END,
  ]);
  const extract = ["tar", "-x", "--no-same-owner", "-C", "/", "-f"];
  if (archive.byteLength <= STDIN_CHUNK_BYTES) {
    await exactly(api, id, [...extract, "-"], signal, archive);
    return;
  }
  const staged = `/tmp/rakazo-upload-${randomUUID()}`;
  try {
    for (let offset = 0; offset < archive.byteLength; offset += STDIN_CHUNK_BYTES) {
      const append = offset === 0 ? 'umask 077; cat > "$1"' : 'cat >> "$1"';
      await exactly(
        api,
        id,
        ["sh", "-c", append, "sh", staged],
        signal,
        archive.subarray(offset, offset + STDIN_CHUNK_BYTES),
      );
    }
    await exactly(api, id, [...extract, staged], signal);
  } finally {
    await bestEffort(
      "remove a staged DigitalOcean upload",
      runCommand(api, id, `rm -f -- ${shellQuote(staged)}`, { timeoutMs: 10_000 }),
    );
  }
}
