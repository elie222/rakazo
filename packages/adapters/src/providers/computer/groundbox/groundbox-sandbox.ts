import type { UnreferencedMachine, UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import { SandboxRateLimitError } from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { COMPUTER_SIZE_SPECS } from "@rakazo/contracts";
import { pollUntil, retry } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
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
import type { GroundboxCredential, GroundboxFetch } from "./groundbox-api.js";
import {
  GROUNDBOX_MAX_EXEC_SECONDS,
  GroundboxApi,
  GroundboxApiError,
  PAUSED,
  RUNNING,
  SHUT_DOWN,
} from "./groundbox-api.js";

const START_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
/**
 * The shared desktop runtime keeps its files under /home/user. Groundbox's image runs commands
 * as `runner`, whose home is /home/runner and who has sudo with no password.
 */
const LINK_HOME =
  '[ -e /home/user ] || { sudo -n mkdir -p /home && sudo -n ln -s "$HOME" /home/user; }';

export interface GroundboxSandboxOptions {
  /** The deployment's or account's API key, or an account's signed-in key. */
  apiKey: GroundboxCredential;
  apiUrl?: string;
  unreferencedMachines?: UnreferencedMachineRecords;
}

/** Groundbox runs the VM; the shared Linux runtime owns each bot's desktop. */
export class GroundboxSandboxProvider extends RemoteDesktopSandboxProvider {
  private readonly api: GroundboxApi;

  constructor(options: GroundboxSandboxOptions, fetchImpl?: GroundboxFetch) {
    const api = new GroundboxApi(options.apiKey, options.apiUrl, fetchImpl);
    super({
      id: "groundbox",
      label: "Groundbox",
      // The SDK below holds the key; the shared runtime only passes this back to it.
      apiKey: "",
      template: "sandbox",
      sdk: groundboxSdk(api, options.unreferencedMachines),
      // A command past its deadline comes back as exit 124, never as an error.
      isTimeoutError: () => false,
    });
    this.api = api;
  }

  /** Deleting by id never resumes a paused sandbox; a missing one is already gone. */
  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    await this.api.delete(machine.machineId, signal);
  }
}

export function groundboxSdk(
  api: GroundboxApi,
  machines?: UnreferencedMachineRecords,
): RemoteDesktopSdk {
  return {
    create: async (_template, options, size) => {
      // Groundbox runs every plan size as asked.
      const { vcpus, memoryGb } = COMPUTER_SIZE_SPECS[size ?? "standard"];
      const spec = { cpus: vcpus, memoryGb, metadata: options.metadata };
      const sandbox = await api.create(spec).catch((error: unknown) => {
        // Free credit from a partner lets a sandbox live a day, not 30; it pauses sooner instead.
        const minutes = error instanceof GroundboxApiError && error.trial.maxSandboxMinutes;
        if (!minutes || error.trial.limit !== "sandbox_lifetime") throw error;
        return api.create({ ...spec, timeoutMinutes: minutes });
      });
      const created = {
        provider: "groundbox",
        machineId: sandbox.id,
        homeKey: options.metadata.botId,
      };
      await recordUnreferencedMachine(machines, created);
      try {
        await untilRunning(api, sandbox.id);
        return await openDesktop(api, sandbox.id);
      } catch (error) {
        // Nothing has the new computer's reference yet, so nothing else would delete it.
        await deleteUnreferencedMachine(machines, created, (signal) =>
          api.delete(sandbox.id, signal),
        );
        throw error;
      }
    },
    connect: async (id) => {
      await untilRunning(api, id, { wake: true });
      return openDesktop(api, id);
    },
    connectRunning: async (id) => {
      const { status } = await api.sandbox(id);
      if (status !== RUNNING) throw notRunning(status);
      return desktop(api, id, await api.tunnel(id));
    },
    isRunning: async (id, { signal }) => (await api.sandbox(id, signal)).status === RUNNING,
    pause: async (id) => {
      try {
        const { status } = await api.sandbox(id);
        if (status === PAUSED || status === "pausing" || status === SHUT_DOWN) return;
        await api.pause(id);
      } catch (error) {
        if (!isSandboxNotFoundError(error)) throw error;
      }
    },
    kill: (id) => api.delete(id),
  };
}

/**
 * Waits for the sandbox to run. With `wake`, a paused or shut-down one is resumed or started,
 * also once one that was pausing or stopping settles there.
 */
async function untilRunning(
  api: GroundboxApi,
  id: string,
  { wake = false }: { wake?: boolean } = {},
): Promise<void> {
  let woken = false;
  await pollUntil(
    async () => {
      try {
        const { status } = await api.sandbox(id);
        if (status === PAUSED || status === SHUT_DOWN) {
          if (!wake || woken) throw notRunning(status);
          woken = true;
          await (status === PAUSED ? api.resume(id) : api.start(id));
          return false;
        }
        return status === RUNNING;
      } catch (error) {
        // A throttled read says nothing about the computer; the next look asks again.
        if (error instanceof SandboxRateLimitError) return false;
        throw error;
      }
    },
    {
      intervalMs: (looks) => Math.min(2_000, 250 * looks),
      timeoutMs: START_TIMEOUT_MS,
      waitingFor: "the Groundbox computer to start",
    },
  );
}

function notRunning(status: string) {
  const error = new Error(`Groundbox computer is ${status}`);
  error.name = "SandboxNotRunningError";
  return error;
}

/** On a new or resumed computer, points the desktop runtime's home at the sandbox user's. */
async function openDesktop(api: GroundboxApi, id: string): Promise<RemoteDesktop> {
  const computer = desktop(api, id, await api.tunnel(id));
  const linked = await computer.commands.run(LINK_HOME, { timeoutMs: 60_000 });
  if (linked.exitCode !== 0)
    throw new Error(linked.stderr.trim() || `Groundbox setup failed with exit ${linked.exitCode}`);
  return computer;
}

export function desktop(
  api: GroundboxApi,
  id: string,
  tunnel: RemoteDesktop["tunnel"],
): RemoteDesktop {
  const run = (command: string, options: CommandStartOpts = {}) =>
    runCommand(api, id, command, options);
  return {
    sandboxId: id,
    tunnel,
    getHost: () => {
      throw new Error("Groundbox computers publish no host; their screens use the tunnel");
    },
    readSize: async () => {
      const { cpus, memory_gb } = await api.sandbox(id);
      return (Object.keys(COMPUTER_SIZE_SPECS) as ComputerSize[]).find(
        (size) =>
          COMPUTER_SIZE_SPECS[size].vcpus === cpus &&
          COMPUTER_SIZE_SPECS[size].memoryGb === memory_gb,
      );
    },
    // Groundbox's auto-stop is set for 30 days at create; this only proves the computer still runs.
    setTimeout: async () => {
      let status: string;
      try {
        status = (await api.sandbox(id)).status;
      } catch (error) {
        // box() drops this handle on any throw. A rate limit says nothing about the computer.
        if (!(error instanceof SandboxRateLimitError)) throw error;
        getLogger().warn("sandbox.status_check_skipped", {
          provider: "groundbox",
          reason: "rate_limited",
        });
        return;
      }
      if (status !== RUNNING) throw notRunning(status);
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
      read: (path, { signal }) =>
        transfer(() => api.readFile(id, path, MAX_FILE_BYTES, signal), signal),
      write: async (files, { signal }) => {
        for (const file of files) {
          await transfer(
            () => api.writeFile(id, file.path, new Uint8Array(file.data), signal),
            signal,
          );
        }
      },
    },
  };
}

/** A refused call never ran, so a transfer waits out the rate limit and sends it again. */
function transfer<T>(call: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  return retry(call, {
    attempts: 5,
    retryable: (error) => error instanceof SandboxRateLimitError,
    signal,
  });
}

/** Runs `command` in bash; its environment travels in the request, not on the command line. */
async function runCommand(
  api: GroundboxApi,
  id: string,
  command: string,
  { cwd, envs, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS, signal }: CommandStartOpts,
): Promise<CommandResult> {
  const outcome = await api.exec(id, {
    argv: ["bash", "-c", command],
    ...(cwd && { cwd }),
    ...(envs && { env: envs }),
    timeoutMs,
    signal,
  });
  if (!("aborted" in outcome) && !outcome.timedOut)
    return { exitCode: outcome.exitCode, stdout: outcome.stdout, stderr: outcome.stderr };
  const message =
    "aborted" in outcome
      ? "command aborted\n"
      : `command timed out after ${Math.min(timeoutMs, GROUNDBOX_MAX_EXEC_SECONDS * 1_000)} ms\n`;
  const output = "aborted" in outcome ? { stdout: "", stderr: "" } : outcome;
  return {
    stdout: output.stdout,
    stderr: `${output.stderr}${message}`,
    exitCode: "aborted" in outcome ? 130 : 124,
    error: message,
  };
}
