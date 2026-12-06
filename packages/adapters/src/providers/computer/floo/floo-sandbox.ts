import type { Readable } from "node:stream";
import type {
  AdapterContext,
  ComputerActionRequest,
  ComputerInput,
  ComputerObservation,
  ComputerRef,
  ControlLeaseRef,
  ScreenRequest,
  ScreenSession,
  TerminalRequest,
  UnreferencedMachine,
  UnreferencedMachineRecords,
} from "@rakazo/adapter-kit";
import { pollUntil } from "@rakazo/core";
import { COMPUTER_CACHE_ENV } from "@rakazo/core/node/desktop-runtime";
import { bestEffort } from "@rakazo/logging";
import type { RawExecEvent } from "../../../computers/sandbox/exec-computer.js";
import {
  RawExecChannel,
  COMPUTER_IMAGE_WORKSPACE as WORKSPACE,
} from "../../../computers/sandbox/exec-computer.js";
import {
  DESKTOP_PORT_START,
  ImageComputerSandbox,
} from "../../../computers/sandbox/image-computer-sandbox.js";
import { deleteUnreferencedMachine } from "../../../computers/sandbox/sandbox-cleanup.js";
import { sandboxNotFoundError } from "../../../computers/sandbox/sandbox-errors.js";

// Pin a release tag or digest with FLOO_COMPUTER_IMAGE in production.
const DEFAULT_COMPUTER_IMAGE = "ghcr.io/elie222/rakazo/computer:edge";
/** The floo app every computer runs under, so the org sees them together. */
const DEFAULT_APP = "rakazo-computers";
// A desktop with a browser needs room: floo's small sandbox (1 vCPU, 512 MiB) cannot hold Chromium.
// Its medium one (2 vCPU, 2 GiB) can: a desktop with Chromium used about 400 MiB on it.
const DEFAULT_CPU = 2;
const DEFAULT_MEMORY_MIB = 2048;
/** A persistent floo sandbox lives a day at most; Rakazo restores a replacement after that. */
const LIFETIME_MS = 24 * 60 * 60 * 1000;
const DEFAULT_READY_TIMEOUT_MS = 120_000;
// floo keeps an idle machine up for 30 seconds by default and resumes one in about a second, so
// a computer that runs a command now and then is far cheaper with a short wait.
const DEFAULT_KEEP_WARM_SECONDS = 5;
const BOT_ID_TAG = "rakazo-bot-id";
// floo runs commands as root and ignores the image's USER, so each command takes the image
// user's identity as Docker's `USER 1000:1000` gives it: no supplementary groups.
export const IMAGE_USER = [
  "setpriv",
  "--reuid=1000",
  "--regid=1000",
  "--clear-groups",
  "--",
  "env",
  `HOME=${WORKSPACE}`,
  "USER=rakazo",
  "LOGNAME=rakazo",
];
// The image's own start command, which a container runtime would run as PID 1. It brings up the
// display and the screen gateway; it runs without the identity wrapper it creates the files for.
const START_DESKTOP = [
  "mkdir -p /tmp/rakazo",
  "setsid env -u LD_PRELOAD /usr/local/bin/rakazo-computer </dev/null >/tmp/rakazo/computer.log 2>&1 &",
].join("\n");

/** What a command floo runs hands back: output as it comes, its exit code, and a way to stop it. */
export interface FlooProcess {
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  /** The exit code; -1 once the command outlived its timeout. */
  wait(): Promise<number>;
  kill(): Promise<void>;
}

/** The part of a floo-sandbox `Sandbox` a computer uses. */
export interface FlooSandbox {
  readonly sandboxId: string;
  exec(
    command: string[],
    params: { mode: "binary"; pty: boolean; timeoutMs: number; workdir: string },
  ): Promise<FlooProcess>;
  /** The exit code once the sandbox has finished, else null. */
  poll(): Promise<number | null>;
  getTags(): Promise<Record<string, string>>;
  tunnels(): Promise<Record<number, { url: string }>>;
  experimentalPause(): Promise<void>;
  experimentalResume(): Promise<void>;
  terminate(): Promise<void>;
}

export interface FlooSandboxSdk {
  create(request: {
    image: string;
    cpu: number;
    memoryMiB: number;
    env: Record<string, string>;
    tags: Record<string, string>;
    keepWarmSeconds: number;
  }): Promise<FlooSandbox>;
  /** Throws an error named `NotFoundError` for an id floo does not know. */
  fromId(sandboxId: string): Promise<FlooSandbox>;
}

export interface FlooSandboxOptions {
  apiKey: string;
  orgId?: string;
  app?: string;
  computerImage?: string;
  cpu?: number;
  memoryMiB?: number;
  /** Seconds to keep an idle machine attached after a command. */
  keepWarmSeconds?: number;
  readyTimeoutMs?: number;
  unreferencedMachines?: UnreferencedMachineRecords;
}

/** A persistent floo sandbox with the Rakazo desktop started on first use. */
export class FlooSandboxProvider extends ImageComputerSandbox {
  private readonly sdk: () => Promise<FlooSandboxSdk>;
  private readonly computerImage: string;
  private readonly cpu: number;
  private readonly memoryMiB: number;
  private readonly keepWarmSeconds: number;
  private readonly readyTimeoutMs: number;
  private readonly unreferencedMachines: UnreferencedMachineRecords | undefined;
  private readonly sandboxes = new Map<string, Promise<FlooSandbox>>();
  private readonly screenHosts = new Map<string, Promise<string>>();
  private readonly desktopStarts = new Map<string, Promise<void>>();
  constructor(options: FlooSandboxOptions, sdk?: FlooSandboxSdk) {
    super("floo", "floo");
    this.computerImage = options.computerImage?.trim() || DEFAULT_COMPUTER_IMAGE;
    this.cpu = positive(options.cpu, DEFAULT_CPU);
    this.memoryMiB = positive(options.memoryMiB, DEFAULT_MEMORY_MIB);
    this.keepWarmSeconds = positive(options.keepWarmSeconds, DEFAULT_KEEP_WARM_SECONDS);
    this.readyTimeoutMs = positive(options.readyTimeoutMs, DEFAULT_READY_TIMEOUT_MS);
    this.unreferencedMachines = options.unreferencedMachines;
    let loading: Promise<FlooSandboxSdk> | undefined;
    this.sdk = () => {
      loading ??= sdk ? Promise.resolve(sdk) : flooSdk(options.apiKey, options.orgId, options.app);
      return loading;
    };
  }

  billsWhileRunning(): boolean {
    return true;
  }

  protected override persistentHome(): boolean {
    return true;
  }

  async provision(
    request: { botId: string; homePath: string; providerRef?: string; providerKind?: string },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    context.signal.throwIfAborted();
    if (request.providerKind === "floo" && request.providerRef) {
      const kept = await this.reconnect(request.providerRef, request.botId);
      if (kept)
        return { id: kept, botId: request.botId, kind: "floo", providerRef: kept, fresh: false };
    }
    const sdk = await this.sdk();
    const sandbox = await sdk.create({
      image: this.computerImage,
      cpu: this.cpu,
      memoryMiB: this.memoryMiB,
      env: { ...COMPUTER_CACHE_ENV, VNC_RESOLUTION: "1280x800" },
      tags: { [BOT_ID_TAG]: request.botId },
      keepWarmSeconds: this.keepWarmSeconds,
    });
    this.sandboxes.set(sandbox.sandboxId, Promise.resolve(sandbox));
    const computer: ComputerRef = {
      id: sandbox.sandboxId,
      botId: request.botId,
      kind: "floo",
      providerRef: sandbox.sandboxId,
      fresh: true,
    };
    try {
      // The first command boots the machine, so a computer that cannot run one fails its create.
      const probe = await this.shell.run(computer, ["true"], context, this.readyTimeoutMs);
      if (probe.code !== 0)
        throw new Error(probe.stderr || "the floo computer could not run a command");
    } catch (error) {
      await deleteUnreferencedMachine(
        this.unreferencedMachines,
        { provider: "floo", machineId: sandbox.sandboxId },
        () => this.terminate(sandbox.sandboxId),
      );
      throw error;
    }
    return computer;
  }

  /**
   * True while floo has the sandbox, paused or not: floo reports no pause, and resumes a paused
   * sandbox for its next call, so a paused computer answers as a running one does.
   */
  async isRunning(computer: ComputerRef, _context: AdapterContext): Promise<boolean> {
    if (computer.kind !== "floo") return false;
    const sandbox = await this.find(this.sandboxId(computer));
    return !!sandbox && (await sandbox.poll()) === null;
  }

  override async connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    await this.desktop(computer, context);
    return super.connectScreen(computer, request, context);
  }

  override async connectTerminal(
    computer: ComputerRef,
    request: TerminalRequest,
    context: AdapterContext,
  ) {
    await this.desktop(computer, context);
    return super.connectTerminal(computer, request, context);
  }

  override async setScreenControl(
    computer: ComputerRef,
    interactive: boolean,
    context: AdapterContext,
    controlToken?: string,
  ): Promise<void> {
    // A run ends by taking its control back; with no desktop there is none to take back.
    if (interactive) await this.desktop(computer, context);
    else if (!(await this.screenGatewayUp(computer, context))) return;
    await super.setScreenControl(computer, interactive, context, controlToken);
  }

  override async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    lease: ControlLeaseRef,
    context: AdapterContext,
  ): Promise<void> {
    await this.desktop(computer, context);
    await super.sendInput(computer, input, lease, context);
  }

  override async observe(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<ComputerObservation> {
    await this.desktop(computer, context);
    return super.observe(computer, context);
  }

  override async act(
    computer: ComputerRef,
    request: ComputerActionRequest,
    context: AdapterContext,
  ) {
    await this.desktop(computer, context);
    return super.act(computer, request, context);
  }

  protected async relayBindHost(): Promise<string> {
    // floo's tunnel reaches the port at the machine's own address.
    return "0.0.0.0";
  }

  /** The sandbox's tunnel host, which serves the desktop gateway's port. */
  protected async screenAddress(computer: ComputerRef): Promise<string> {
    const id = this.sandboxId(computer);
    let host = this.screenHosts.get(id);
    if (!host) {
      host = this.sandbox(computer).then(async (sandbox) => {
        const tunnel = (await sandbox.tunnels())[DESKTOP_PORT_START];
        if (!tunnel) throw new Error(`floo computer ${id} has no screen tunnel`);
        return new URL(tunnel.url).host;
      });
      host.catch(() => this.screenHosts.delete(id));
      this.screenHosts.set(id, host);
    }
    return host;
  }

  protected override async screenOrigin(
    computer: ComputerRef,
    port: number,
    _context: AdapterContext,
  ): Promise<string> {
    // Every screen shares the gateway port; the gateway tells them apart by token.
    if (port !== DESKTOP_PORT_START)
      throw new Error(`floo computers serve screens on ${DESKTOP_PORT_START} only`);
    return `https://${await this.screenAddress(computer)}`;
  }

  async stop(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    const sandbox = await this.find(this.sandboxId(computer));
    if (!sandbox || (await sandbox.poll()) !== null) return;
    await sandbox.experimentalPause();
  }

  async destroy(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    await this.terminate(this.sandboxId(computer));
  }

  async deleteMachine(machine: UnreferencedMachine): Promise<void> {
    await this.terminate(machine.machineId);
  }

  protected async *execRaw(
    computer: ComputerRef,
    command: string[],
    signal: AbortSignal,
    timeoutMs: number,
    stdin?: Readable,
    tty = false,
  ): AsyncIterable<RawExecEvent> {
    let process: FlooProcess | undefined;
    const channel = new RawExecChannel(
      signal,
      timeoutMs,
      () => void bestEffort("stop floo command", process?.kill()),
    );
    try {
      const sandbox = await this.sandbox(computer);
      if (!channel.done) {
        const started = sandbox.exec([...IMAGE_USER, ...command], {
          mode: "binary",
          pty: tty,
          // The channel ends the command at its own deadline; floo's is a backstop past it.
          timeoutMs: timeoutMs + 30_000,
          workdir: WORKSPACE,
        });
        await Promise.race([
          started.then(
            (running) => {
              process = running;
              if (channel.done)
                return void bestEffort("stop cancelled floo command", running.kill());
              const output = [
                pump(running.stdout, (data) => channel.push({ type: "stdout", data })),
                pump(running.stderr, (data) => channel.push({ type: "stderr", data })),
              ];
              if (stdin) feed(stdin, running.stdin).catch((error) => channel.fail(error));
              else void bestEffort("close floo command input", running.stdin.close());
              // Output is read to its end before the exit, so none comes after it.
              Promise.all([running.wait(), ...output]).then(
                ([code]) => channel.finish(code === -1 ? 124 : code),
                (error) => channel.fail(error),
              );
            },
            (error) => channel.fail(error),
          ),
          channel.settled,
        ]);
      }
      yield* channel.drain();
      if (channel.failure) {
        if (isNotFound(channel.failure)) {
          this.forget(this.sandboxId(computer));
          throw gone(this.sandboxId(computer), channel.failure);
        }
        throw channel.failure;
      }
    } finally {
      channel.close();
      stdin?.destroy();
    }
  }

  /** The desktop, started once at a time for each sandbox. */
  private desktop(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const id = this.sandboxId(computer);
    let starting = this.desktopStarts.get(id);
    if (!starting) {
      starting = this.startDesktop(computer, context).finally(() => this.desktopStarts.delete(id));
      this.desktopStarts.set(id, starting);
    }
    return starting;
  }

  /** Starts the image's desktop unless its gateway already answers, and waits for it. */
  private async startDesktop(computer: ComputerRef, context: AdapterContext): Promise<void> {
    if (await this.screenGatewayUp(computer, context)) return;
    const started = await this.shell.run(computer, ["bash", "-c", START_DESKTOP], context, 30_000);
    if (started.code !== 0)
      throw new Error(started.stderr || "could not start the floo computer's desktop");
    await pollUntil(() => this.screenGatewayUp(computer, context), {
      intervalMs: 500,
      timeoutMs: this.readyTimeoutMs,
      signal: context.signal,
      onTimeout: () => {
        throw new Error(
          `floo computer ${computer.id} did not start its desktop within ${this.readyTimeoutMs} ms`,
        );
      },
    });
  }

  /** The kept sandbox, resumed, or undefined when it finished or is gone. */
  private async reconnect(sandboxId: string, botId: string): Promise<string | undefined> {
    const sandbox = await this.find(sandboxId);
    if (!sandbox || (await sandbox.poll()) !== null) {
      this.forget(sandboxId);
      return undefined;
    }
    const owner = (await sandbox.getTags())[BOT_ID_TAG];
    if (owner !== botId) throw new Error(`floo computer ${sandboxId} belongs to another bot`);
    await sandbox.experimentalResume();
    return sandboxId;
  }

  private async sandbox(computer: ComputerRef): Promise<FlooSandbox> {
    const id = this.sandboxId(computer);
    const sandbox = await this.find(id);
    if (!sandbox) throw gone(id);
    return sandbox;
  }

  private async find(sandboxId: string): Promise<FlooSandbox | undefined> {
    let found = this.sandboxes.get(sandboxId);
    if (!found) {
      found = this.sdk().then((sdk) => sdk.fromId(sandboxId));
      this.sandboxes.set(sandboxId, found);
    }
    try {
      return await found;
    } catch (error) {
      this.sandboxes.delete(sandboxId);
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  private async terminate(sandboxId: string): Promise<void> {
    const sandbox = await this.find(sandboxId);
    this.forget(sandboxId);
    if (!sandbox) return;
    try {
      await sandbox.terminate();
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  private forget(sandboxId: string): void {
    this.sandboxes.delete(sandboxId);
    this.screenHosts.delete(sandboxId);
  }

  private sandboxId(computer: ComputerRef): string {
    return computer.providerRef || computer.id;
  }
}

/** floo-sandbox over this org's API key, loaded only when a floo computer is used. */
async function flooSdk(
  apiKey: string,
  orgId: string | undefined,
  appName = DEFAULT_APP,
): Promise<FlooSandboxSdk> {
  const { FlooClient } = await import("floo-sandbox");
  const floo = new FlooClient({ apiKey, ...(orgId ? { orgId } : {}) });
  let app: ReturnType<typeof floo.apps.fromName> | undefined;
  return {
    async create(request) {
      app ??= floo.apps.fromName(appName, { createIfMissing: true }).catch((error: unknown) => {
        app = undefined;
        throw error;
      });
      const sandbox = await floo.sandboxes.create(
        await app,
        floo.images.fromRegistry(request.image),
        {
          cpu: request.cpu,
          memoryMiB: request.memoryMiB,
          env: request.env,
          timeoutMs: LIFETIME_MS,
          encryptedPorts: [DESKTOP_PORT_START],
          experimentalPersistent: true,
          experimentalOptions: { keep_warm: request.keepWarmSeconds },
        },
      );
      try {
        await sandbox.setTags(request.tags);
      } catch (error) {
        await bestEffort("remove untagged floo computer", sandbox.terminate());
        throw error;
      }
      return sandbox;
    },
    fromId: (sandboxId) => floo.sandboxes.fromId(sandboxId),
  };
}

async function pump(stream: ReadableStream<Uint8Array>, push: (data: Buffer) => void) {
  for await (const chunk of stream) push(Buffer.from(chunk));
}

async function feed(input: Readable, stdin: WritableStream<Uint8Array>) {
  const writer = stdin.getWriter();
  try {
    for await (const chunk of input)
      await writer.write(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk));
    await writer.close();
  } finally {
    writer.releaseLock();
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && error.name === "NotFoundError";
}

function gone(sandboxId: string, cause?: unknown): Error {
  return sandboxNotFoundError(`floo computer ${sandboxId} no longer exists`, { cause });
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}
