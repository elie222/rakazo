import type { ExecOutput } from "../../../computers/sandbox/exec-computer.test-support.js";
import { execComputerShell } from "../../../computers/sandbox/exec-computer.test-support.js";
import type {
  CloudflareClient,
  CloudflareCreateOptions,
  CloudflareExecOptions,
  CloudflareMachine,
} from "./cloudflare-client.js";
import type { CloudflareSandboxOptions } from "./cloudflare-sandbox.js";
import { CloudflareSandboxProvider } from "./cloudflare-sandbox.js";

type Runner = (command: string[], input: Buffer) => ExecOutput;

/** The computers Worker in memory. */
export class FakeCloudflare implements CloudflareClient {
  readonly origin = "https://computers.example.test";
  readonly machines = new Map<string, CloudflareMachine & { created?: CloudflareCreateOptions }>();
  /** Set to make every new container fail to start. */
  startFailure?: string;

  constructor(private readonly runner: Runner = () => ({})) {}

  headers(name: string) {
    return { Authorization: "Bearer test-token", "X-Rakazo-Computer": name };
  }

  async create(name: string, options: CloudflareCreateOptions) {
    this.machines.set(name, {
      botId: options.botId,
      running: !this.startFailure,
      failure: this.startFailure,
      created: options,
    });
  }

  async get(name: string) {
    return this.machines.get(name);
  }

  async remove(name: string) {
    this.machines.delete(name);
  }

  async exec(name: string, command: string[], options: CloudflareExecOptions): Promise<number> {
    if (!this.machines.get(name)?.running) throw new Error("the computer is not running");
    const chunks: Buffer[] = [];
    for await (const chunk of options.stdin ?? []) chunks.push(Buffer.from(chunk));
    const result = this.runner(command, Buffer.concat(chunks));
    if (result.stdout?.length) await options.stdout(Buffer.from(result.stdout));
    if (result.stderr?.length) options.stderr(Buffer.from(result.stderr));
    return result.code ?? 0;
  }
}

export function providerFor(fake = new FakeCloudflare(), options: CloudflareSandboxOptions = {}) {
  return new CloudflareSandboxProvider(options, fake);
}

/** The real adapter over the in-memory Worker, running commands in the shared shell. */
export function emulatedCloudflare() {
  const shell = execComputerShell();
  const fake = new FakeCloudflare((command, input) => shell.run(command, input));
  return { fake, provider: providerFor(fake) };
}
