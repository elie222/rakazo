import { randomBytes } from "node:crypto";
import type { Readable } from "node:stream";
import type {
  AdapterContext,
  ComputerRef,
  PageBrowserCommand,
  PageBrowserResult,
  ScreenRequest,
  TerminalRequest,
  UnreferencedMachine,
  UnreferencedMachineRecords,
} from "@rakazo/adapter-kit";
import { SandboxUnavailableError } from "@rakazo/adapter-kit";
import { deadlineSignal, pollUntil } from "@rakazo/core";
import { COMPUTER_CACHE_ENV } from "@rakazo/core/node/desktop-runtime";
import { getLogger } from "@rakazo/logging";
import type { RawExecEvent } from "../../../computers/sandbox/exec-computer.js";
import { RawExecChannel } from "../../../computers/sandbox/exec-computer.js";
import { ImageComputerSandbox } from "../../../computers/sandbox/image-computer-sandbox.js";
import {
  deleteUnreferencedMachine,
  recordUnreferencedMachine,
} from "../../../computers/sandbox/sandbox-cleanup.js";
import { computerGoneError } from "../../../computers/sandbox/sandbox-errors.js";
import type { CloudflareClient, CloudflareMachine } from "./cloudflare-client.js";

// The image needs more disk than the smaller types have, and a browser more than half a CPU.
const DEFAULT_INSTANCE = "standard-2";
// The first computer in a location downloads the image, which can take minutes.
const DEFAULT_READY_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;

export interface CloudflareSandboxOptions {
  instance?: string;
  readyTimeoutMs?: number;
  unreferencedMachines?: UnreferencedMachineRecords;
}

/**
 * Computers on Cloudflare Containers, each owned by a Durable Object of the Worker in
 * `infra/sandboxes/cloudflare`. The Worker runs commands over a WebSocket and proxies screens.
 * Containers are deleted when their computer stops; the saved workspace is the persistence.
 */
export class CloudflareSandboxProvider extends ImageComputerSandbox {
  private readonly instance: string;
  private readonly readyTimeoutMs: number;
  private readonly machines: UnreferencedMachineRecords | undefined;

  constructor(
    options: CloudflareSandboxOptions,
    private readonly client: CloudflareClient,
  ) {
    super("cloudflare-containers", "Cloudflare");
    this.instance = options.instance ?? DEFAULT_INSTANCE;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.machines = options.unreferencedMachines;
  }

  billsWhileRunning(): boolean {
    return true;
  }

  async provision(
    request: {
      botId: string;
      homePath: string;
      providerRef?: string;
      providerKind?: ComputerRef["kind"];
    },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    const { signal } = context;
    const { botId } = request;
    signal.throwIfAborted();
    if (request.providerKind === "cloudflare-containers" && request.providerRef) {
      const name = request.providerRef;
      const existing = await this.machine(name, signal);
      if (existing) this.assertOwner(existing, name, botId);
      if (existing?.running) {
        try {
          await this.waitForReady(name, botId, context);
          return {
            id: name,
            botId,
            kind: "cloudflare-containers",
            providerRef: name,
            fresh: false,
          };
        } catch (error) {
          signal.throwIfAborted();
          // A fresh container gets the saved workspace instead.
          getLogger().warn("replace a Cloudflare computer that did not answer", { error, name });
        }
      }
      if (existing) await this.discard(name, botId);
    }
    // A new name for every start, so a later one never adopts what an abandoned one created.
    const name = `rakazo-${randomBytes(8).toString("hex")}`;
    await recordUnreferencedMachine(this.machines, {
      provider: "cloudflare-containers",
      machineId: name,
      homeKey: botId,
    });
    try {
      await this.client.create(
        name,
        { botId, instance: this.instance, env: COMPUTER_CACHE_ENV },
        deadlineSignal(REQUEST_TIMEOUT_MS, signal),
      );
      await this.waitForReady(name, botId, context);
    } catch (error) {
      await this.discard(name, botId);
      throw error;
    }
    return { id: name, botId, kind: "cloudflare-containers", providerRef: name, fresh: true };
  }

  async isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (computer.kind !== "cloudflare-containers") return false;
    return (await this.machine(machineName(computer), context.signal))?.running === true;
  }

  async stop(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    await this.removeOwned(machineName(computer), computer.botId);
  }

  async destroy(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    await this.removeOwned(machineName(computer), computer.botId);
  }

  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    await this.client.remove(machine.machineId, deadlineSignal(REQUEST_TIMEOUT_MS, signal));
  }

  async pageBrowser(
    computer: ComputerRef,
    request: PageBrowserCommand,
    context: AdapterContext,
  ): Promise<PageBrowserResult> {
    return this.desktops.pageBrowser(computer, request, context);
  }

  override async connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ) {
    return this.routed(computer, await super.connectScreen(computer, request, context));
  }

  override async connectTerminal(
    computer: ComputerRef,
    request: TerminalRequest,
    context: AdapterContext,
  ) {
    return this.routed(computer, await super.connectTerminal(computer, request, context));
  }

  protected async screenAddress(): Promise<string> {
    return new URL(this.client.origin).hostname;
  }

  /** The port stays in the address only until `routed` moves it to a header. */
  protected override async screenOrigin(_computer: ComputerRef, port: number): Promise<string> {
    return `https://${await this.screenAddress()}:${port}`;
  }

  /** Cloudflare reaches the container over its network interface. */
  protected async relayBindHost() {
    return "0.0.0.0";
  }

  protected override async screenControlFailure(computer: ComputerRef, error: unknown) {
    return this.goneOr(machineName(computer), error);
  }

  protected async *execRaw(
    computer: ComputerRef,
    command: string[],
    signal: AbortSignal,
    timeoutMs: number,
    stdin?: Readable,
    tty?: boolean,
  ): AsyncIterable<RawExecEvent> {
    const name = machineName(computer);
    const stop = new AbortController();
    let resumed: Promise<void> | undefined;
    let resume: (() => void) | undefined;
    const channel = new RawExecChannel(
      signal,
      timeoutMs,
      () => stop.abort(),
      (paused) => {
        resume?.();
        resume = undefined;
        resumed = paused
          ? new Promise<void>((resolve) => {
              resume = resolve;
            })
          : undefined;
      },
    );
    this.client
      .exec(name, command, {
        stdin,
        tty,
        signal: stop.signal,
        stdout: (data) => {
          channel.push({ type: "stdout", data });
          return resumed;
        },
        stderr: (data) => channel.push({ type: "stderr", data }),
      })
      .then(
        (code) => channel.finish(code),
        (error: unknown) => channel.fail(error),
      );
    try {
      yield* channel.drain();
      if (channel.failure) throw await this.goneOr(name, channel.failure);
    } finally {
      channel.close();
      stdin?.destroy();
      stop.abort();
    }
  }

  /** One Worker serves every screen, told by header which computer and port to reach. */
  private routed<T extends { url: string | null }>(computer: ComputerRef, session: T) {
    if (!session.url) return session;
    const url = new URL(session.url);
    const headers = {
      ...this.client.headers(machineName(computer)),
      "X-Rakazo-Port": url.port,
    };
    url.port = "";
    return { ...session, url: url.toString(), headers };
  }

  private async waitForReady(name: string, botId: string, context: AdapterContext) {
    const computer: ComputerRef = {
      id: name,
      botId,
      kind: "cloudflare-containers",
      providerRef: name,
    };
    const ready = async () => {
      if (await this.screenGatewayUp(computer, context)) return true;
      const machine = await this.machine(name, context.signal);
      if (machine?.running) return false;
      throw new Error(
        `Cloudflare computer ${name} did not start: ${machine?.failure ?? "it is not running"}`,
      );
    };
    await pollUntil(ready, {
      intervalMs: 500,
      timeoutMs: this.readyTimeoutMs,
      signal: context.signal,
      onTimeout: () => {
        throw new SandboxUnavailableError({
          cause: new Error(
            `Cloudflare computer ${name} did not become ready within ${this.readyTimeoutMs} ms`,
          ),
        });
      },
    });
  }

  private async removeOwned(name: string, botId: string): Promise<void> {
    const signal = deadlineSignal(REQUEST_TIMEOUT_MS);
    const machine = await this.client.get(name, signal);
    if (!machine) return;
    this.assertOwner(machine, name, botId);
    await this.client.remove(name, signal);
  }

  /** Deletes a computer nothing will use again, or hands it to the sweep. Never rejects. */
  private async discard(name: string, botId: string): Promise<void> {
    await deleteUnreferencedMachine(
      this.machines,
      { provider: "cloudflare-containers", machineId: name, homeKey: botId },
      (signal) => this.client.remove(name, signal),
    );
  }

  private machine(name: string, signal: AbortSignal): Promise<CloudflareMachine | undefined> {
    return this.client.get(name, deadlineSignal(REQUEST_TIMEOUT_MS, signal));
  }

  private assertOwner(machine: CloudflareMachine, name: string, botId: string) {
    if (machine.botId !== botId) {
      throw new Error(`Cloudflare computer ${name} belongs to another bot`);
    }
  }

  /** Reports a computer that is confirmed missing or stopped as gone, and anything else as it was. */
  private async goneOr(name: string, error: unknown): Promise<unknown> {
    try {
      const machine = await this.client.get(name, deadlineSignal(REQUEST_TIMEOUT_MS));
      return machine?.running ? error : computerGoneError("Cloudflare", name, error);
    } catch {
      return error;
    }
  }
}

function machineName(computer: ComputerRef): string {
  return computer.providerRef || computer.id;
}
