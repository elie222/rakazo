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
  /** Commands that have not ended, by the pid file their wrapper writes. */
  running: Map<string, () => void>;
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
  /** The next request fails with this. */
  failure: SandboxPleaseTestError | undefined;
  private sequence = 0;

  async create(params: SandboxPleaseCreateParams): Promise<SandboxPleaseMachine> {
    this.request(`create ${params.sandbox} ${params.size}`);
    if (this.unavailableSizes.has(params.size))
      throw new SandboxPleaseTestError(400, "no_eligible_provider");
    const id = `sbx_test${++this.sequence}`;
    this.sandboxes.set(id, { status: "running", params, files: new Map(), running: new Map() });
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
          this.live(id).files.set(path, new Uint8Array(content));
        },
        readBytes: async (path) => {
          this.request(`read ${path}`);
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
    if (command.startsWith("for _ in")) {
      for (const [pidFile, stop] of sandbox.running) if (command.includes(pidFile)) stop();
      return ok();
    }
    const tokens = parse(command);
    if (tokens[0] !== "timeout") return ok();
    const [, , , seconds, , , inner] = tokens as string[];
    const pidFile = command.match(/echo \$! > (\S+)/)![1]!;
    if (this.hangs(inner!)) {
      return new Promise((resolve) => {
        const timer = setTimeout(
          () => resolve({ exitCode: 124, stdout: "", stderr: "" }),
          Number(seconds) * 1000,
        );
        sandbox.running.set(pidFile, () => {
          clearTimeout(timer);
          resolve({ exitCode: 143, stdout: "", stderr: "" });
        });
      });
    }
    const parsed = parse(inner!, (name) => env[name] ?? "");
    const argv = parsed.filter((token): token is string => typeof token === "string");
    if (argv.length !== parsed.length) return ok();
    const { exitCode = 0, stdout = "" } = simpleCommand(argv, env);
    return { exitCode, stdout, stderr: "" };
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
