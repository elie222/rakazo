import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { availableParallelism, totalmem } from "node:os";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  AdapterContext,
  ComputerRef,
  PageBrowserCommand,
  PageBrowserResult,
  SandboxStopOptions,
} from "@rakazo/adapter-kit";
import { SandboxMemoryFullError, SandboxUnavailableError } from "@rakazo/adapter-kit";
import type { LocalComputerSize, LocalComputerSizeOptions } from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import { COMPUTER_CACHE_ENV } from "@rakazo/core/node/desktop-runtime";
import { bestEffort, getLogger } from "@rakazo/logging";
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
import {
  computerGoneError,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";
import { vmMemoryBytes } from "./local-vm-memory.js";

const GIB = 1024 ** 3;
const DEFAULT_COMPUTER_IMAGE = "ghcr.io/elie222/rakazo/computer:edge";
const DEFAULT_CPUS = "2";
const DEFAULT_MEMORY = "2g";
const DEFAULT_READY_TIMEOUT_MS = 120_000;
const CLI_TIMEOUT_MS = 60_000;
// The first computer downloads the image (about 600 MB compressed).
const CREATE_TIMEOUT_MS = 15 * 60_000;
const IMAGE_USER = "1000";
// Root creates this once the firewall is loaded. The bot's files are on the disk when a stopped VM
// starts again, so nothing of theirs may run before that. /dev/shm is empty at every boot.
const FIREWALL_READY = "/dev/shm/rakazo-firewall-ready";
const IMAGE_COMMAND = [
  "/usr/bin/env",
  "-u",
  "LD_PRELOAD",
  "/bin/sh",
  "-c",
  `until [ -e ${FIREWALL_READY} ]; do /bin/sleep 0.1; done; exec /usr/local/bin/rakazo-computer`,
];
const BOT_ID_LABEL = "rakazo.bot-id";
const KIND = "local-vm";

export interface AppleContainerSandboxOptions {
  /** The `container` CLI. The desktop app points this at its bundled copy. */
  cli?: string;
  computerImage?: string;
  cpus?: string;
  memory?: string;
  readyTimeoutMs?: number;
  /** Tests only: what this Mac has. */
  host?: { memoryBytes?: number; cpus?: number };
}

interface ContainerRecord {
  configuration?: {
    id?: string;
    labels?: Record<string, string>;
    resources?: { memoryInBytes?: number };
    initProcess?: { arguments?: string[] };
  };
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
  private readonly host: { memoryBytes: number; cpus: number };
  /** Memory of the VMs this process is starting, by VM name. */
  private readonly starting = new Map<string, number>();

  constructor(options: AppleContainerSandboxOptions = {}) {
    super(KIND, "VM");
    this.cli = options.cli?.trim() || "container";
    this.computerImage = options.computerImage?.trim() || DEFAULT_COMPUTER_IMAGE;
    this.cpus = options.cpus?.trim() || DEFAULT_CPUS;
    this.memory = options.memory?.trim() || DEFAULT_MEMORY;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.host = { memoryBytes: totalmem(), cpus: availableParallelism(), ...options.host };
  }

  override describe() {
    const base = super.describe();
    return {
      ...base,
      capabilities: { ...base.capabilities, localSizes: this.localSizes() },
    };
  }

  private localSizes(): LocalComputerSizeOptions {
    const defaultGb = (vmMemoryBytes(this.memory) ?? 0) / GIB;
    return {
      memoryGb: [2, 4, 6, 8, 12, 16].filter((gb) => gb * GIB < this.host.memoryBytes),
      cpus: [1, 2, 4, 6, 8].filter((cpus) => cpus <= this.host.cpus),
      defaults: {
        memoryGb: Math.round(defaultGb * 10) / 10 || null,
        cpus: Number.parseInt(this.cpus, 10) || null,
      },
    };
  }

  async provision(
    request: {
      botId: string;
      homePath: string;
      providerRef?: string;
      providerKind?: ComputerRef["kind"];
      resumeOnly?: boolean;
      localSize?: LocalComputerSize;
    },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    const { signal } = context;
    signal.throwIfAborted();
    let replaced: string | undefined;
    if (request.providerKind === KIND && request.providerRef) {
      const name = request.providerRef;
      const existing = await this.inspect(name, signal);
      if (existing) this.assertOwner(existing, name, request.botId);
      const running = existing?.status?.state === "running";
      if (existing && (running || waitsForFirewall(existing))) {
        const release = running
          ? undefined
          : await this.reserveMemory(request.botId, name, memoryOf(existing), signal);
        try {
          await this.reconnect(name, request.botId, running, context);
        } finally {
          release?.();
        }
        return {
          id: name,
          botId: request.botId,
          kind: KIND,
          providerRef: name,
          fresh: false,
          started: !running,
        };
      }
      if (existing) replaced = name;
    }
    if (request.resumeOnly) throw computerGoneError("VM", request.providerRef ?? request.botId);
    const name = `rakazo-${randomUUID()}`;
    const runArgs = this.runArgs(name, request.botId, request.localSize);
    const memory = vmMemoryBytes(runArgs[runArgs.indexOf("--memory") + 1]!) ?? 0;
    const release = await this.reserveMemory(request.botId, name, memory, signal);
    try {
      if (replaced) await this.remove(replaced).catch(() => {});
      await this.removeOrphans(request.botId, request.providerRef, signal);
      await this.cliRun(["network", "create", name], signal);
      await this.cliRun(runArgs, signal, { timeoutMs: CREATE_TIMEOUT_MS });
      await this.lockDown(name, signal);
      await this.waitForReady(name, request.botId, context);
    } catch (error) {
      await this.remove(name).catch(() => {});
      throw error;
    } finally {
      release();
    }
    return { id: name, botId: request.botId, kind: KIND, providerRef: name, fresh: true };
  }

  /**
   * Starts the VM if it is stopped and loads its firewall. Its disk may hold files that were never
   * saved, so a failure stops the VM instead of removing it. One that was already running is only
   * stopped when its firewall could not be loaded; cancelling leaves it the rules it had.
   */
  private async reconnect(name: string, botId: string, running: boolean, context: AdapterContext) {
    const { signal } = context;
    let lockedDown = false;
    try {
      if (!running) await this.cliRun(["start", name], signal);
      await this.lockDown(name, signal);
      lockedDown = true;
      await this.waitForReady(name, botId, context);
    } catch (error) {
      if (!running || !(lockedDown || signal.aborted))
        await bestEffort(
          "stop a VM computer that could not reconnect",
          this.cliRun(["stop", name], AbortSignal.timeout(CLI_TIMEOUT_MS)),
        );
      throw error;
    }
  }

  /** The `container run` argv: a VM of its own on its own network, running as the image user. */
  runArgs(name: string, botId: string, size?: LocalComputerSize): string[] {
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
      String(size?.cpus ?? this.cpus),
      "--memory",
      size?.memoryGb ? `${size.memoryGb}g` : this.memory,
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
    const name = containerName(computer);
    const record = await this.inspect(name, context.signal);
    if (record?.status?.state !== "running") return false;
    if (!waitsForFirewall(record)) return true;
    // One started outside Rakazo, or by a start that was cut short, has no firewall yet.
    const probe = `[ -e ${FIREWALL_READY} ] && echo ready || echo waiting`;
    const { stdout } = await this.cliRun(
      ["exec", "--workdir", "/", name, "/bin/sh", "-c", probe],
      context.signal,
    );
    return stdout.trim() === "ready";
  }

  async isStopped(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (computer.kind !== KIND) return false;
    const record = await this.inspect(containerName(computer), context.signal);
    return record?.status?.state === "stopped" && waitsForFirewall(record);
  }

  /** Computers are removed when they stop, once saved; the saved workspace is the persistence. */
  async stop(
    computer: ComputerRef,
    _context?: AdapterContext,
    options?: SandboxStopOptions,
  ): Promise<void> {
    const name = containerName(computer);
    if (!options?.keepUnsaved) return this.removeOwned(name, computer.botId);
    const signal = AbortSignal.timeout(CLI_TIMEOUT_MS);
    const existing = await this.inspect(name, signal);
    if (!existing) return;
    this.assertOwner(existing, name, computer.botId);
    await this.cliRun(["stop", name], signal);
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

  /**
   * Holds a VM's memory until its start has finished, and refuses the start when the VMs would be
   * given all of the Mac's memory. With no other bot's VM up there is nothing to stop, so the
   * start goes ahead.
   */
  private async reserveMemory(botId: string, name: string, bytes: number, signal: AbortSignal) {
    // A start that finishes while the list is read may be in neither, so remember it from before.
    const before = [...this.starting];
    const records = await this.listContainers(signal);
    // Nothing below waits, so two starts in this process cannot both take the last of the memory.
    const used = new Map([...before, ...this.starting]);
    let otherBot = used.size > 0;
    for (const record of records) {
      const id = record.configuration?.id;
      const owner = record.configuration?.labels?.[BOT_ID_LABEL];
      if (!id || owner === botId || record.status?.state === "stopped") continue;
      used.set(id, memoryOf(record));
      otherBot ||= owner !== undefined;
    }
    const total = [...used.values()].reduce((sum, value) => sum + value, bytes);
    if (otherBot && total >= this.host.memoryBytes) throw new SandboxMemoryFullError();
    this.starting.set(name, bytes);
    return () => {
      this.starting.delete(name);
    };
  }

  /** Every VM, or none when the CLI cannot list them: that must not keep a computer from starting. */
  private async listContainers(signal: AbortSignal): Promise<ContainerRecord[]> {
    try {
      return JSON.parse(
        (await this.cliRun(["ls", "--all", "--format", "json"], signal)).stdout || "[]",
      );
    } catch (error) {
      signal.throwIfAborted();
      getLogger().warn("list VM computers", { error });
      return [];
    }
  }

  private async removeOrphans(botId: string, keep: string | undefined, signal: AbortSignal) {
    for (const record of await this.listContainers(signal)) {
      const id = record.configuration?.id;
      if (!id || id === keep || record.configuration?.labels?.[BOT_ID_LABEL] !== botId) continue;
      await this.remove(id).catch((error) =>
        getLogger().warn("remove VM computer left by an earlier start", { error }),
      );
    }
  }

  /** Removes the VM and its network; either may already be gone. Throws if the VM is still there. */
  private async remove(name: string) {
    try {
      await this.cliRun(["rm", "--force", name], AbortSignal.timeout(CLI_TIMEOUT_MS));
    } catch (error) {
      if (await this.inspect(name, AbortSignal.timeout(CLI_TIMEOUT_MS))) throw error;
    } finally {
      await this.cliRun(["network", "rm", name], AbortSignal.timeout(CLI_TIMEOUT_MS), {
        allowFailure: true,
      });
    }
  }

  /** Loads the firewall as root, checks it is in place, then lets the VM's own command start. */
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
    await asRoot([name, "mkdir", "-p", FIREWALL_READY]);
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
        signal: deadlineSignal(timeoutMs, signal),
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

function memoryOf(record: ContainerRecord): number {
  return record.configuration?.resources?.memoryInBytes ?? 0;
}

/** VMs made by older releases start their command at once, so a stopped one is not started again. */
function waitsForFirewall(record: ContainerRecord): boolean {
  return !!record.configuration?.initProcess?.arguments?.some((argument) =>
    argument.includes(FIREWALL_READY),
  );
}

function containerName(computer: ComputerRef): string {
  return computer.providerRef || computer.id;
}
