import type { UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import { parse } from "shell-quote";
import { simpleCommand } from "../../../computers/screens/linux-desktop.test-support.js";
import type {
  SandboxPleaseApi,
  SandboxPleaseCreateParams,
  SandboxPleaseExecResult,
  SandboxPleaseMachine,
} from "./sandboxplease-sandbox.js";
import { SandboxPleaseSandboxProvider } from "./sandboxplease-sandbox.js";

interface EmulatedSandbox {
  status: SandboxPleaseMachine["status"];
  params: SandboxPleaseCreateParams;
  files: Map<string, Uint8Array>;
  /** Claims taken by a command wrapper or a stop script; a wrapper whose claim is taken never starts. */
  claimed: Set<string>;
  /** Commands that have not ended, by claim; stopping one reports whether it exited. */
  running: Map<string, () => boolean>;
}

/** Shaped like the SDK's errors: an HTTP status and a stable code. */
export class SandboxPleaseTestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfter?: number,
  ) {
    super(`[${code}] test`);
  }
}

/**
 * In-memory SandboxPlease API: the sandbox lifecycle, commands and files, and the SDK's error
 * shapes, so the real adapter's translation runs offline. Its shell understands only what the
 * adapter sends: the command wrapper, the stop script, setup scripts, `env`, `echo` and
 * `printenv`.
 */
export class SandboxPleaseEmulator implements SandboxPleaseApi {
  readonly sandboxes = new Map<string, EmulatedSandbox>();
  /** Every request the adapter made, in order. */
  readonly requests: string[] = [];
  /** Commands matching this never exit on their own; they end when stopped or at their deadline. */
  hangs: (command: string) => boolean = () => false;
  /** Sizes no provider runs. */
  unavailableSizes = new Set<string>();
  /** Running commands that keep going after SIGTERM. */
  ignoresTerm = false;
  /** Command starts and file transfers wait for this, as when the provider queues them. */
  held: Promise<void> | undefined;
  /** Every command that started, in order. */
  readonly started: string[] = [];
  /** Runs as each command starts, before it reads anything. */
  onStart: (command: string, files: Map<string, Uint8Array>) => void = () => {};
  /** The next request fails with this. */
  failure: SandboxPleaseTestError | undefined;
  private sequence = 0;

  async create(params: SandboxPleaseCreateParams): Promise<SandboxPleaseMachine> {
    this.request(`create ${params.sandbox} ${params.size}`);
    if (this.unavailableSizes.has(params.size))
      throw new SandboxPleaseTestError(400, "no_eligible_provider");
    const id = `sbx_test${++this.sequence}`;
    this.sandboxes.set(id, {
      status: "running",
      params,
      files: new Map(),
      claimed: new Set(),
      running: new Map(),
    });
    return this.machine(id);
  }

  async get(id: string): Promise<SandboxPleaseMachine> {
    this.request(`get ${id}`);
    if (!this.sandboxes.has(id)) throw new SandboxPleaseTestError(404, "not_found");
    return this.machine(id);
  }

  private request(name: string) {
    this.requests.push(name);
    const failure = this.failure;
    this.failure = undefined;
    if (failure) throw failure;
  }

  /** Calls on a killed sandbox end with 409, and a paused one waits for a resume. */
  private live(id: string): EmulatedSandbox {
    const sandbox = this.sandboxes.get(id)!;
    if (sandbox.status === "killed") throw new SandboxPleaseTestError(409, "sandbox_ended");
    if (sandbox.status === "paused") throw new SandboxPleaseTestError(409, "sandbox_paused");
    return sandbox;
  }

  private machine(id: string): SandboxPleaseMachine {
    const sandbox = this.sandboxes.get(id)!;
    return {
      id,
      status: sandbox.status,
      size: { name: sandbox.params.size },
      exec: async (cmd, options) => {
        this.request(`exec ${id}`);
        return this.exec(this.live(id), cmd, options.env ?? {});
      },
      pause: async () => {
        this.request(`pause ${id}`);
        this.live(id).status = "paused";
      },
      resume: async () => {
        this.request(`resume ${id}`);
        if (sandbox.status === "paused") sandbox.status = "running";
      },
      kill: async () => {
        this.request(`kill ${id}`);
        sandbox.status = "killed";
      },
      files: {
        write: async (path, content) => {
          this.request(`write ${path}`);
          await this.held;
          this.live(id).files.set(path, new Uint8Array(content));
        },
        readBytes: async (path) => {
          this.request(`read ${path}`);
          await this.held;
          const file = this.live(id).files.get(path);
          if (!file) throw new SandboxPleaseTestError(404, "not_found");
          return new Uint8Array(file);
        },
      },
    };
  }

  private async exec(
    sandbox: EmulatedSandbox,
    command: string,
    env: Record<string, string>,
  ): Promise<SandboxPleaseExecResult> {
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    const stopping = command.match(/^mkdir (\S+) 2>\/dev\/null && exit 0/)?.[1];
    if (stopping) {
      if (!sandbox.claimed.has(stopping)) {
        sandbox.claimed.add(stopping);
        return ok();
      }
      const stop = sandbox.running.get(stopping);
      if (!stop || stop()) return ok();
      return { exitCode: 4, stdout: "", stderr: "" };
    }
    const claim = command.match(/^mkdir (\S+) 2>\/dev\/null \|\| exit 130/)?.[1];
    if (!claim) return ok();
    await this.held;
    if (sandbox.claimed.has(claim)) return { exitCode: 130, stdout: "", stderr: "" };
    sandbox.claimed.add(claim);
    const result = await this.start(sandbox, command, claim, env);
    sandbox.claimed.delete(claim);
    sandbox.running.delete(claim);
    return result;
  }

  private async start(
    sandbox: EmulatedSandbox,
    command: string,
    claim: string,
    env: Record<string, string>,
  ): Promise<SandboxPleaseExecResult> {
    const [, , , seconds, , , inner] = parse(command.slice(command.indexOf("\n") + 1)) as string[];
    this.started.push(inner!);
    this.onStart(inner!, sandbox.files);
    if (this.hangs(inner!)) {
      return new Promise((resolve) => {
        const timer = setTimeout(
          () => resolve({ exitCode: 124, stdout: "", stderr: "" }),
          Number(seconds) * 1000,
        );
        sandbox.running.set(claim, () => {
          if (this.ignoresTerm) return false;
          clearTimeout(timer);
          resolve({ exitCode: 143, stdout: "", stderr: "" });
          return true;
        });
      });
    }
    const file = this.fileCommand(sandbox.files, inner!);
    if (file) return file;
    const parsed = parse(inner!, (name) => env[name] ?? "");
    const argv = parsed.filter((token): token is string => typeof token === "string");
    if (argv.length !== parsed.length) return { exitCode: 0, stdout: "", stderr: "" };
    const { exitCode = 0, stdout = "" } = simpleCommand(argv, env);
    return { exitCode, stdout, stderr: "" };
  }

  /** The adapter's `stat` and bounded read, against the files written through the API. */
  private fileCommand(
    files: Map<string, Uint8Array>,
    command: string,
  ): SandboxPleaseExecResult | undefined {
    const missing = { exitCode: 1, stdout: "", stderr: "No such file or directory" };
    const stat = command.match(/^stat -L -c '%s %a' -- (.+)$/);
    if (stat) {
      const file = files.get(parse(stat[1]!)[0] as string);
      return file ? { exitCode: 0, stdout: `${file.byteLength} 644\n`, stderr: "" } : missing;
    }
    const read = command.match(/^set -o pipefail; head -c (\d+) -- (.+) \| base64 -w 0$/);
    if (read) {
      const file = files.get(parse(read[2]!)[0] as string);
      if (!file) return missing;
      const stdout = Buffer.from(file.subarray(0, Number(read[1]))).toString("base64");
      return { exitCode: 0, stdout, stderr: "" };
    }
    return undefined;
  }
}

/** The real SandboxPlease adapter, SDK translation included, over the in-memory emulator. */
export function emulatedSandboxPlease(
  emulator = new SandboxPleaseEmulator(),
  options: { sandbox?: string; machines?: UnreferencedMachineRecords } = {},
) {
  const provider = () =>
    new SandboxPleaseSandboxProvider(
      {
        apiKey: "test-sandboxplease-key",
        sandbox: options.sandbox,
        unreferencedMachines: options.machines,
      },
      async () => emulator,
    );
  return { emulator, provider };
}
