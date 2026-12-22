import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  AdapterContext,
  ComputerRef,
  LocalComputerSizing,
  LocalVmProvisionOptions,
  PageBrowserCommand,
  PageBrowserResult,
} from "@rakazo/adapter-kit";
import {
  SandboxDamagedError,
  SandboxProvisionCleanupError,
  SandboxUnavailableError,
} from "@rakazo/adapter-kit";
import { COMPUTER_CACHE_ENV } from "@rakazo/core/node/desktop-runtime";
import type { RawExecEvent } from "../../../computers/sandbox/exec-computer.js";
import {
  RawExecChannel,
  COMPUTER_IMAGE_WORKSPACE as WORKSPACE,
} from "../../../computers/sandbox/exec-computer.js";
import {
  DESKTOP_PORT_START,
  ImageComputerSandbox,
  READY_PORT,
} from "../../../computers/sandbox/image-computer-sandbox.js";
import { sandboxNotFoundError } from "../../../computers/sandbox/sandbox-errors.js";
import { localVmMemoryArgument, localVmSizing } from "./local-vm-sizing.js";

const DEFAULT_COMPUTER_IMAGE = "ghcr.io/elie222/rakazo/computer:edge";
const DEFAULT_CPUS = "2";
const DEFAULT_MEMORY = "2g";
const DEFAULT_READY_TIMEOUT_MS = 120_000;
const CLI_TIMEOUT_MS = 60_000;
const WORKSPACE_UNWRITABLE = "unwritable";
const WORKSPACE_PROBE = ["/bin/sh", "-c", `test -w . || echo ${WORKSPACE_UNWRITABLE}`];
const WORKSPACE_PROBE_TIMEOUT_MS = 10_000;
// The first computer downloads the image (about 600 MB compressed).
const CREATE_TIMEOUT_MS = 15 * 60_000;
const IMAGE_USER = "1000";
const IMAGE_COMMAND = ["/usr/bin/env", "-u", "LD_PRELOAD", "/usr/local/bin/rakazo-computer"];
const BOT_ID_LABEL = "rakazo.bot-id";
const KIND = "local-vm";

export interface AppleContainerSandboxOptions {
  /** The `container` CLI. The desktop app points this at its bundled copy. */
  cli?: string;
  computerImage?: string;
  cpus?: string;
  memory?: string;
  readyTimeoutMs?: number;
}

interface ContainerRecord {
  configuration?: { id?: string; labels?: Record<string, string> };
  status?: {
    state?: string;
    networks?: { ipv4Address?: string; ipv4Gateway?: string; network?: string }[];
  };
}

/**
 * The VM's own firewall: the public IPv4 internet and DNS on the gateway out, nothing to the Mac,
 * the LAN, link-local, CGNAT or multicast, and no IPv6 beyond neighbour discovery, since global
 * IPv6 addresses would reach the Mac and the LAN directly; in, only the host to the screen ports.
 */
export function localVmFirewall(gateway: string): string {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(gateway)) throw new Error(`invalid VM gateway ${gateway}`);
  return `add table inet rakazo
delete table inet rakazo
table inet rakazo {
  chain output {
    type filter hook output priority filter; policy accept;
    oif "lo" accept
    ct state established,related accept
    ip daddr ${gateway} meta l4proto { tcp, udp } th dport 53 accept
    ip daddr ${gateway} reject
    ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3 } reject
    icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-solicit } accept
    meta nfproto ipv6 reject
  }
  chain input {
    type filter hook input priority filter; policy drop;
    iif "lo" accept
    ct state established,related accept
    ip saddr ${gateway} tcp dport { ${READY_PORT}, ${DESKTOP_PORT_START} } accept
    icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-advert } accept
  }
}
`;
}

/**
 * Each computer is one lightweight Linux VM started from the published computer image by
 * Apple's `container` runtime (Virtualization.framework), on a network of its own so computers
 * cannot reach each other. No Docker, supervisor or socket is involved; the API, worker and web
 * reach the screen gateway on the VM's address, as with Incus.
 */
export class AppleContainerSandboxProvider extends ImageComputerSandbox {
  private readonly cli: string;
  private readonly computerImage: string;
  private readonly cpus: string;
  private readonly memory: string;
  private readonly readyTimeoutMs: number;

  constructor(options: AppleContainerSandboxOptions = {}) {
    super(KIND, "VM");
    this.cli = options.cli?.trim() || "container";
    this.computerImage = options.computerImage?.trim() || DEFAULT_COMPUTER_IMAGE;
    this.cpus = options.cpus?.trim() || DEFAULT_CPUS;
    this.memory = options.memory?.trim() || DEFAULT_MEMORY;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  }

  override describe() {
    const descriptor = super.describe();
    return {
      ...descriptor,
      capabilities: {
        ...descriptor.capabilities,
        localSizing: localVmSizing(this.memory, this.cpus),
      },
    };
  }

  override async prepare(computer: ComputerRef, context: AdapterContext): Promise<void> {
    context.signal.throwIfAborted();
    let setupFailure: { error: unknown } | undefined;
    try {
      await super.prepare(computer, context);
    } catch (error) {
      context.signal.throwIfAborted();
      setupFailure = { error };
    }
    if (await this.workspaceIsUnwritable(computer, context)) {
      throw new SandboxDamagedError(setupFailure ? { cause: setupFailure.error } : undefined);
    }
    if (setupFailure) throw setupFailure.error;
  }

  /** Only the probe's own answer counts; a probe that could not run proves nothing about damage. */
  private async workspaceIsUnwritable(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<boolean> {
    try {
      const probe = await this.shell.run(
        computer,
        WORKSPACE_PROBE,
        context,
        WORKSPACE_PROBE_TIMEOUT_MS,
      );
      context.signal.throwIfAborted();
      return probe.code === 0 && probe.stdout.trim() === WORKSPACE_UNWRITABLE;
    } catch {
      context.signal.throwIfAborted();
      return false;
    }
  }

  async provision(
    request: {
      botId: string;
      homePath: string;
      providerRef?: string;
      providerKind?: ComputerRef["kind"];
      resumeOnly?: boolean;
    } & LocalVmProvisionOptions,
    context: AdapterContext,
  ): Promise<ComputerRef> {
    const { signal } = context;
    signal.throwIfAborted();
    if (request.providerKind === KIND && request.providerRef) {
      const name = request.providerRef;
      const existing = await this.inspect(name, signal);
      if (existing) this.assertOwner(existing, name, request.botId);
      if (existing?.status?.state === "running") {
        const reused: ComputerRef = {
          id: name,
          botId: request.botId,
          kind: KIND,
          providerRef: name,
          fresh: false,
        };
        try {
          await this.lockDown(name, signal);
        } catch (error) {
          return this.rollbackProvision(reused, error);
        }
        await this.waitForReady(name, request.botId, context);
        return reused;
      }
      if (existing && !request.resumeOnly) await this.remove(name);
    }
    await this.removeOrphans(request.botId, request.providerRef, signal);
    if (request.resumeOnly)
      throw sandboxNotFoundError(`VM computer ${request.providerRef} is no longer running`);
    await request.beforeLocalVmCreate?.();
    const name = `rakazo-${randomUUID()}`;
    const fresh: ComputerRef = {
      id: name,
      botId: request.botId,
      kind: KIND,
      providerRef: name,
      fresh: true,
    };
    try {
      await this.cliRun(["network", "create", name], signal);
      await this.cliRun(this.runArgs(name, request.botId, request.localResources), signal, {
        timeoutMs: CREATE_TIMEOUT_MS,
      });
      await this.lockDown(name, signal);
      await this.waitForReady(name, request.botId, context);
    } catch (error) {
      return this.rollbackProvision(fresh, error);
    }
    return fresh;
  }

  private async rollbackProvision(ref: ComputerRef, error: unknown): Promise<never> {
    try {
      await this.remove(ref.providerRef);
    } catch (cleanupError) {
      throw new SandboxProvisionCleanupError(ref, error, cleanupError);
    }
    throw error;
  }

  /** The `container run` argv: a VM of its own on its own network, running as the image user. */
  runArgs(name: string, botId: string, localResources?: LocalComputerSizing): string[] {
    const environment = { ...COMPUTER_CACHE_ENV, VNC_RESOLUTION: "1280x800" };
    return [
      "run",
      "--detach",
      "--name",
      name,
      "--network",
      name,
      "--label",
      `${BOT_ID_LABEL}=${botId}`,
      "--cpus",
      localResources ? String(localResources.cpus) : this.cpus,
      "--memory",
      localResources ? localVmMemoryArgument(localResources.memoryGb) : this.memory,
      "--shm-size",
      "1g",
      "--uid",
      IMAGE_USER,
      "--gid",
      IMAGE_USER,
      "--cap-drop",
      "ALL",
      // Only root execs get it, to load the firewall; uid 1000 runs with no new privileges.
      "--cap-add",
      "CAP_NET_ADMIN",
      ...Object.entries(environment).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      "--entrypoint",
      "setpriv",
      this.computerImage,
      "--no-new-privs",
      "--",
      ...IMAGE_COMMAND,
    ];
  }

  async isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (computer.kind !== KIND) return false;
    return (
      (await this.inspect(containerName(computer), context.signal))?.status?.state === "running"
    );
  }

  /** Computers are removed when they stop; the saved workspace is the persistence. */
  async stop(computer: ComputerRef): Promise<void> {
    await this.removeOwned(containerName(computer), computer.botId);
    // An interrupted boot can leave the previous VM's name on the row. Never remove a
    // different guest here: a concurrent Reset may already have created its replacement.
    const remaining = await this.ownedContainerIds(
      computer.botId,
      AbortSignal.timeout(CLI_TIMEOUT_MS),
    );
    if (remaining.length > 0) {
      throw new Error("A local VM still exists for this computer.");
    }
  }

  async destroy(computer: ComputerRef): Promise<void> {
    await this.removeOwned(containerName(computer), computer.botId);
  }

  async pageBrowser(
    computer: ComputerRef,
    request: PageBrowserCommand,
    context: AdapterContext,
  ): Promise<PageBrowserResult> {
    return this.desktops.pageBrowser(computer, request, context);
  }

  private async removeOwned(name: string, botId: string) {
    const existing = await this.inspect(name, AbortSignal.timeout(CLI_TIMEOUT_MS));
    if (existing) this.assertOwner(existing, name, botId);
    await this.remove(name);
  }

  private async removeOrphans(botId: string, keep: string | undefined, signal: AbortSignal) {
    for (const id of await this.ownedContainerIds(botId, signal)) {
      if (id !== keep) await this.remove(id);
    }
  }

  private async ownedContainerIds(botId: string, signal: AbortSignal): Promise<string[]> {
    const records = JSON.parse(
      (await this.cliRun(["ls", "--all", "--format", "json"], signal)).stdout || "[]",
    ) as ContainerRecord[];
    return records.flatMap((record) => {
      const id = record.configuration?.id;
      return id && record.configuration?.labels?.[BOT_ID_LABEL] === botId ? [id] : [];
    });
  }

  /** Removes the VM and its network; either may already be gone. */
  private async remove(name: string) {
    try {
      const result = await this.cliRun(
        ["rm", "--force", name],
        AbortSignal.timeout(CLI_TIMEOUT_MS),
        { allowFailure: true },
      );
      if (result.code !== 0) {
        const existing = await this.inspect(name, AbortSignal.timeout(CLI_TIMEOUT_MS));
        if (existing) {
          throw new Error(`container rm failed: ${result.stderr.trim() || `exit ${result.code}`}`);
        }
      }
    } finally {
      await this.cliRun(["network", "rm", name], AbortSignal.timeout(CLI_TIMEOUT_MS), {
        allowFailure: true,
      });
    }
  }

  /** Loads the firewall as root and checks it is in place; the caller removes the VM on failure. */
  private async lockDown(name: string, signal: AbortSignal) {
    const gateway = (await this.inspect(name, signal))?.status?.networks?.[0]?.ipv4Gateway;
    if (!gateway) throw new Error(`VM computer ${name} has no network gateway`);
    // `/`, not the image WORKDIR: /home/rakazo is mode 0700 and uid 0 cannot chdir into it.
    const asRoot = async (args: string[], input?: string) => {
      const result = await this.cliRun(
        ["exec", "--uid", "0", "--gid", "0", "--workdir", "/", ...args],
        signal,
        { allowFailure: true, input },
      );
      if (result.code !== 0) {
        const detail = result.stderr.trim() || `exit ${result.code}`;
        const missingNft = detail.includes("nft: not found");
        throw new Error(
          `VM computer ${name} could not lock down its network${
            missingNft ? "; local-vm needs a computer image with nft" : ""
          }: ${detail}`,
        );
      }
    };
    await asRoot(["--interactive", name, "nft", "-f", "-"], localVmFirewall(gateway));
    await asRoot([name, "nft", "list", "table", "inet", "rakazo"]);
  }

  private assertOwner(record: ContainerRecord, name: string, botId: string) {
    if (record.configuration?.labels?.[BOT_ID_LABEL] !== botId) {
      throw new Error(`VM computer ${name} belongs to another bot`);
    }
  }

  private async waitForReady(name: string, botId: string, context: AdapterContext) {
    const deadline = Date.now() + this.readyTimeoutMs;
    const computer: ComputerRef = { id: name, botId, kind: KIND, providerRef: name };
    while (true) {
      if (await this.screenGatewayUp(computer, context)) return;
      if (Date.now() >= deadline) {
        throw new SandboxUnavailableError({
          cause: new Error(
            `VM computer ${name} did not become ready within ${this.readyTimeoutMs} ms`,
          ),
        });
      }
      await sleep(500, undefined, { signal: context.signal });
    }
  }

  private async inspect(name: string, signal: AbortSignal): Promise<ContainerRecord | undefined> {
    const result = await this.cliRun(["inspect", name], signal, { allowFailure: true });
    if (result.code !== 0) {
      if (/not found/i.test(result.stderr)) return undefined;
      throw new Error(`container inspect failed: ${result.stderr.trim() || `exit ${result.code}`}`);
    }
    return (JSON.parse(result.stdout || "[]") as ContainerRecord[])[0];
  }

  protected async relayBindHost() {
    return "0.0.0.0";
  }

  protected async screenAddress(computer: ComputerRef, { signal }: AdapterContext) {
    const name = containerName(computer);
    const record = await this.inspect(name, signal);
    if (!record) throw sandboxNotFoundError(`VM computer ${name} no longer exists`);
    const address = record.status?.networks?.[0]?.ipv4Address?.split("/")[0];
    if (!address) throw new Error("VM computer has no network address");
    return address;
  }

  /** Runs the CLI to completion. A non-zero exit throws unless `allowFailure`. */
  private cliRun(
    args: string[],
    signal: AbortSignal,
    {
      timeoutMs = CLI_TIMEOUT_MS,
      allowFailure = false,
      input,
    }: { timeoutMs?: number; allowFailure?: boolean; input?: string } = {},
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.cli, args, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdin.on("error", () => {});
      child.stdin.end(input);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      child.once("error", reject);
      child.once("close", (code) => {
        const result = { code: code ?? 1, stdout, stderr };
        if (result.code !== 0 && !allowFailure) {
          reject(new Error(`container ${args[0]} failed: ${stderr.trim() || `exit ${code}`}`));
        } else resolve(result);
      });
    });
  }

  protected async *execRaw(
    computer: ComputerRef,
    command: string[],
    signal: AbortSignal,
    timeoutMs: number,
    stdin?: Readable,
    tty = false,
  ): AsyncIterable<RawExecEvent> {
    const child = spawn(
      this.cli,
      [
        "exec",
        "--interactive",
        ...(tty ? ["--tty"] : []),
        "--uid",
        IMAGE_USER,
        "--gid",
        IMAGE_USER,
        "--workdir",
        WORKSPACE,
        containerName(computer),
        "setpriv",
        "--no-new-privs",
        "--",
        ...command,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const stdout = child.stdout;
    const channel = new RawExecChannel(
      signal,
      timeoutMs,
      () => child.kill("SIGTERM"),
      (paused) => {
        // The pipe is the backpressure: a paused stdout blocks the child on its next write.
        if (!stdout) return;
        if (paused) stdout.pause();
        else if (!stdout.destroyed) stdout.resume();
      },
    );
    stdout?.on("data", (data: Buffer) => channel.push({ type: "stdout", data }));
    child.stderr.on("data", (data: Buffer) => channel.push({ type: "stderr", data }));
    child.once("error", (error) => channel.stop(127, `${error.message}\n`));
    child.once("close", (code) => channel.finish(code ?? 1));
    child.stdin.on("error", () => {});
    if (stdin) stdin.pipe(child.stdin);
    else child.stdin.end();
    try {
      yield* channel.drain();
    } finally {
      channel.close();
      stdin?.unpipe(child.stdin);
      if (child.exitCode === null) child.kill("SIGTERM");
    }
  }
}

function containerName(computer: ComputerRef): string {
  return computer.providerRef || computer.id;
}
