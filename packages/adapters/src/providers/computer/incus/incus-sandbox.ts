import { randomUUID, X509Certificate } from "node:crypto";
import { Agent as HttpsAgent } from "node:https";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import type { ConnectionOptions } from "node:tls";
import type {
  AdapterContext,
  ComputerRef,
  PageBrowserCommand,
  PageBrowserResult,
  UnreferencedMachine,
  UnreferencedMachineRecords,
} from "@rakazo/adapter-kit";
import { SandboxUnavailableError } from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import { COMPUTER_CACHE_ENV } from "@rakazo/core/node/desktop-runtime";
import { getLogger } from "@rakazo/logging";
import { Agent, request as httpRequest } from "undici";
import WebSocket from "ws";
import type { RawExecEvent } from "../../../computers/sandbox/exec-computer.js";
import {
  COMMAND_KILL_AFTER_MS,
  RawExecChannel,
  COMPUTER_IMAGE_WORKSPACE as WORKSPACE,
} from "../../../computers/sandbox/exec-computer.js";
import { ImageComputerSandbox } from "../../../computers/sandbox/image-computer-sandbox.js";
import {
  deleteUnreferencedMachine,
  recordUnreferencedMachine,
} from "../../../computers/sandbox/sandbox-cleanup.js";
import { computerGoneError } from "../../../computers/sandbox/sandbox-errors.js";

const DEFAULT_PROJECT = "default";
// Pin a release tag or digest with INCUS_SANDBOX_COMPUTER_IMAGE in production.
const DEFAULT_COMPUTER_IMAGE = "ghcr.io/elie222/rakazo/computer:edge";
// The Docker computer's default ceilings, in Incus units.
const DEFAULT_CPU_LIMIT = "2";
const DEFAULT_MEMORY_LIMIT = "2GiB";
const DEFAULT_PROCESS_LIMIT = "2048";
const DEFAULT_READY_TIMEOUT_MS = 120_000;
// The first computer on a server downloads the image, which can take minutes.
const CREATE_TIMEOUT_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 60_000;
const OPERATION_WAIT_SECONDS = 20;
// Closing an exec's websockets kills only the command itself, so a cancelled command is sent
// SIGTERM first. The `timeout` wrapper passes it to the whole process group and kills the group
// if it is still there after its kill-after delay, so the streams stay open past that.
const TERMINATE_GRACE_MS = COMMAND_KILL_AFTER_MS + 2_000;
// The uid and gid the computer image declares (`USER 1000:1000`). Incus runs the start
// command and exec as root unless told otherwise, so both set it explicitly.
const IMAGE_USER = 1000;
// The computer image's own command (its Dockerfile CMD). The instance starts it without privilege
// escalation, as Docker and Kubernetes computers start, which a restricted project cannot set on
// the container itself.
const IMAGE_COMMAND = "/usr/bin/env -u LD_PRELOAD /usr/local/bin/rakazo-computer";
// Names the bot that owns an instance. An instance carrying another bot's value is never
// reused or replaced.
const BOT_ID_KEY = "user.rakazo-bot-id";

export interface IncusSandboxOptions {
  /** HTTPS address of the Incus API, such as `https://incus.example.test:8443`. */
  url: string;
  clientCert: string;
  clientKey: string;
  /** The server's own certificate. When set, the provider trusts exactly this certificate. */
  serverCert?: string;
  project?: string;
  computerImage?: string;
  cpuLimit?: string;
  memoryLimit?: string;
  processLimit?: string;
  readyTimeoutMs?: number;
  unreferencedMachines?: UnreferencedMachineRecords;
}

export interface IncusResponse {
  metadata: unknown;
  /** Set for background operations, such as `/1.0/operations/<id>`. */
  operation?: string;
}

export interface IncusSocket {
  send(data: Buffer | string): Promise<void>;
  /** A normal close, which also ends the command's input. */
  close(): void;
  /** Stops this socket from reading. Sending still works, so stdin is not stalled. */
  pause(): void;
  resume(): void;
}

export interface IncusSocketHandlers {
  message(data: Buffer, binary: boolean): void;
  close(): void;
  error(error: Error): void;
}

/** The two calls the provider makes to the Incus API. Tests supply an in-memory server. */
export interface IncusClient {
  /** Resolves a successful response and rejects with `IncusError` for an error response. */
  request(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<IncusResponse>;
  /** Opens an operation websocket and resolves once it is connected. */
  websocket(path: string, handlers: IncusSocketHandlers): Promise<IncusSocket>;
}

export class IncusError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "IncusError";
  }
}

interface IncusInstance {
  name?: string;
  status?: string;
  ephemeral?: boolean;
  config?: Record<string, string>;
  state?: {
    network?: Record<
      string,
      { addresses?: { family?: string; address?: string; scope?: string }[] }
    >;
  };
}

interface IncusOperationEntry {
  id?: string;
  status_code?: number;
  resources?: { instances?: string[] };
}

interface IncusOperation {
  status?: string;
  status_code?: number;
  err?: string;
  metadata?: { fds?: Record<string, string>; return?: number } | null;
}

export class IncusSandboxProvider extends ImageComputerSandbox {
  private readonly project: string;
  private readonly machines: UnreferencedMachineRecords | undefined;
  private readonly computerImage: string;
  private readonly cpuLimit: string;
  private readonly memoryLimit: string;
  private readonly processLimit: string;
  private readonly readyTimeoutMs: number;
  private readonly client: IncusClient;

  constructor(options: IncusSandboxOptions, client?: IncusClient) {
    super("incus", "Incus");
    this.machines = options.unreferencedMachines;
    this.project = options.project?.trim() || DEFAULT_PROJECT;
    this.computerImage = options.computerImage?.trim() || DEFAULT_COMPUTER_IMAGE;
    this.cpuLimit = options.cpuLimit?.trim() || DEFAULT_CPU_LIMIT;
    this.memoryLimit = options.memoryLimit?.trim() || DEFAULT_MEMORY_LIMIT;
    this.processLimit = options.processLimit?.trim() || DEFAULT_PROCESS_LIMIT;
    this.readyTimeoutMs =
      Number.isSafeInteger(options.readyTimeoutMs) && (options.readyTimeoutMs ?? 0) > 0
        ? options.readyTimeoutMs!
        : DEFAULT_READY_TIMEOUT_MS;
    this.client = client ?? new IncusHttpClient(options);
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
    signal.throwIfAborted();
    if (request.providerKind === "incus" && request.providerRef) {
      const name = request.providerRef;
      const existing = await this.instance(name, signal);
      if (existing) this.assertOwner(existing, name, request.botId);
      if (existing?.status === "Running") {
        await this.waitForReady(name, request.botId, context);
        return { id: name, botId: request.botId, kind: "incus", providerRef: name, fresh: false };
      }
      // A stopped instance deletes itself; remove one that failed. Its replacement gets a new
      // name, so nothing here waits for it to go.
      if (existing) await this.remove(name, signal).catch(() => {});
    }
    await this.removeOrphans(request.botId, request.providerRef, signal);
    // A new name for every start, as the Daytona provider does: a later start never adopts an
    // instance that an abandoned one created, so that one can be deleted without a race.
    const name = `rakazo-${randomUUID()}`;
    const machine = { provider: "incus", machineId: name, homeKey: request.botId };
    // The name is chosen here, so it is recorded before Incus is asked: a create whose answer is
    // lost, or that this process does not outlive, is still deleted.
    await recordUnreferencedMachine(this.machines, machine);
    await this.create(name, request.botId, signal);
    try {
      await this.waitForReady(name, request.botId, context);
    } catch (error) {
      await deleteUnreferencedMachine(this.machines, machine, (signal) =>
        this.remove(name, signal),
      );
      throw error;
    }
    return { id: name, botId: request.botId, kind: "incus", providerRef: name, fresh: true };
  }

  async isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (computer.kind !== "incus") return false;
    const instance = await this.instance(instanceName(computer), context.signal);
    return instance?.status === "Running";
  }

  protected async relayBindHost(computer: ComputerRef, context: AdapterContext) {
    const address = await this.screenAddress(computer, context);
    return address.includes(":") ? "::" : "0.0.0.0";
  }

  protected override async screenControlFailure(computer: ComputerRef, error: unknown) {
    return this.goneOr(instanceName(computer), error);
  }

  /** Instances are ephemeral: Incus deletes one as soon as it stops. */
  async stop(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    await this.removeOwned(instanceName(computer), computer.botId);
  }

  async destroy(computer: ComputerRef, _context: AdapterContext): Promise<void> {
    await this.removeOwned(instanceName(computer), computer.botId);
  }

  /**
   * The page tools on the computer's Chrome, through the image's `rakazo-page-browser` helper.
   * The Incus exec websocket carries the request on stdin, so `browser_act` fills a saved login
   * without the value reaching argv. This also tells the run the page tools exist: the tool
   * selection offers them only when a provider implements `pageBrowser`.
   */
  async pageBrowser(
    computer: ComputerRef,
    request: PageBrowserCommand,
    context: AdapterContext,
  ): Promise<PageBrowserResult> {
    return this.desktops.pageBrowser(computer, request, context);
  }

  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    await this.remove(machine.machineId, signal);
  }

  private async removeOwned(name: string, botId: string): Promise<void> {
    const signal = AbortSignal.timeout(STOP_TIMEOUT_MS);
    const instance = await this.instance(name, signal);
    if (!instance) return;
    this.assertOwner(instance, name, botId);
    await this.remove(name, signal);
  }

  /**
   * Removes this bot's instances other than its stored one, such as one whose start died before
   * its name was saved. The caller's claim on the computer means no other start is using them.
   * This never blocks a start; every start that creates an instance tries again.
   */
  private async removeOrphans(
    botId: string,
    keep: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    // The filter language has no quoting for other characters; bot ids use none of them.
    if (!/^[A-Za-z0-9_-]+$/.test(botId)) return;
    let instances: IncusInstance[];
    try {
      const filter = encodeURIComponent(`config.${BOT_ID_KEY} eq ${botId}`);
      const { metadata } = await this.request(
        "GET",
        `/1.0/instances?recursion=1&filter=${filter}`,
        signal,
      );
      instances = (metadata ?? []) as IncusInstance[];
    } catch (error) {
      signal.throwIfAborted();
      getLogger().warn("list Incus instances left by earlier starts", { error });
      return;
    }
    for (const instance of instances) {
      if (!instance.name || instance.name === keep || instance.config?.[BOT_ID_KEY] !== botId)
        continue;
      await this.remove(instance.name, signal).catch((error) => {
        signal.throwIfAborted();
        getLogger().warn("remove Incus instance left by an earlier start", { error });
      });
    }
  }

  private instanceSpec(name: string, botId: string) {
    const environment = { ...COMPUTER_CACHE_ENV, VNC_RESOLUTION: "1280x800" };
    return {
      name,
      type: "container",
      // Deleted when it stops, like a Kubernetes pod; the saved workspace is the persistence.
      ephemeral: true,
      start: true,
      source: { type: "image", protocol: "oci", ...ociImageSource(this.computerImage) },
      config: {
        [BOT_ID_KEY]: botId,
        "limits.cpu": this.cpuLimit,
        "limits.memory": this.memoryLimit,
        "limits.processes": this.processLimit,
        // Set here so a profile cannot loosen them. An isolated id map gives each computer its
        // own unprivileged host uid range, apart from other computers and instances.
        "security.privileged": "false",
        "security.nesting": "false",
        "security.idmap.isolated": "true",
        // Enforced like the Docker computer's `User`, instead of trusting the image's
        // `USER`: a custom image without one would start its command as the container's
        // root.
        "oci.uid": String(IMAGE_USER),
        "oci.gid": String(IMAGE_USER),
        "oci.entrypoint": `setpriv --no-new-privs -- ${IMAGE_COMMAND}`,
        ...Object.fromEntries(
          Object.entries(environment).map(([key, value]) => [`environment.${key}`, value]),
        ),
      },
    };
  }

  private assertOwner(instance: IncusInstance, name: string, botId: string) {
    if (instance.config?.[BOT_ID_KEY] !== botId) {
      throw new Error(`Incus instance ${name} belongs to another bot`);
    }
  }

  private async create(name: string, botId: string, signal: AbortSignal): Promise<void> {
    let accepted: IncusResponse | undefined;
    try {
      // Not cancelled with the caller: Incus may accept the request either way, and its answer
      // names the operation to clean up after.
      accepted = await this.request(
        "POST",
        "/1.0/instances",
        new AbortController().signal,
        this.instanceSpec(name, botId),
      );
      signal.throwIfAborted();
      expectSuccess(await this.waitOperation(accepted, signal, CREATE_TIMEOUT_MS));
    } catch (error) {
      // A refusal Incus answered created nothing. Anything else may have, and Incus goes on
      // creating after a caller gives up.
      if (accepted || !(error instanceof IncusError)) void this.discard(name, accepted);
      throw error;
    }
  }

  /**
   * Deletes the instance of a start that failed or was abandoned, once Incus has finished with it.
   * No later start uses its name, so this cannot remove a computer in use.
   */
  private async discard(name: string, accepted: IncusResponse | undefined): Promise<void> {
    const deadline = AbortSignal.timeout(CREATE_TIMEOUT_MS);
    try {
      const creating = accepted ?? (await this.creation(name, deadline));
      if (creating) await this.waitOperation(creating, deadline, CREATE_TIMEOUT_MS);
      await this.remove(name, AbortSignal.timeout(STOP_TIMEOUT_MS));
    } catch (error) {
      getLogger().error("delete Incus instance left by a failed start", error);
    }
  }

  /** The running operation creating `name`, when the request's answer was lost. */
  private async creation(name: string, signal: AbortSignal): Promise<IncusResponse | undefined> {
    const { metadata } = await this.request("GET", "/1.0/operations?recursion=1", signal);
    const target = instancePath(name);
    const operation = Object.values((metadata ?? {}) as Record<string, IncusOperationEntry[]>)
      .flat()
      .find(
        (entry) =>
          (entry.status_code ?? 0) < 200 &&
          entry.resources?.instances?.some((path) => path.split("?")[0] === target),
      );
    return operation?.id
      ? { metadata: {}, operation: `/1.0/operations/${operation.id}` }
      : undefined;
  }

  private async waitForReady(name: string, botId: string, context: AdapterContext): Promise<void> {
    const { signal } = context;
    const deadline = Date.now() + this.readyTimeoutMs;
    const computer: ComputerRef = { id: name, botId, kind: "incus", providerRef: name };
    while (true) {
      const instance = await this.instance(name, signal);
      if (!instance) throw new Error(`Incus instance ${name} disappeared while starting`);
      if (instance.status === "Error") throw new Error(`Incus instance ${name} failed to start`);
      if (
        instance.status === "Running" &&
        instanceAddress(instance) &&
        (await this.screenGatewayUp(computer, context))
      ) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new SandboxUnavailableError({
          cause: new Error(
            `Incus instance ${name} did not become ready within ${this.readyTimeoutMs} ms`,
          ),
        });
      }
      await sleep(500, undefined, { signal });
    }
  }

  /** Stops the instance, which deletes an ephemeral one, and deletes anything left. */
  private async remove(name: string, signal: AbortSignal): Promise<void> {
    const path = instancePath(name);
    try {
      const stopping = await this.request("PUT", `${path}/state`, signal, {
        action: "stop",
        force: true,
      });
      await this.waitOperation(stopping, signal);
    } catch (error) {
      if (isIncusStatus(error, 404)) return;
      // An instance that is already stopped refuses to stop; the delete below settles it.
    }
    if (!(await this.instance(name, signal))) return;
    try {
      const deleting = await this.request("DELETE", path, signal);
      expectSuccess(await this.waitOperation(deleting, signal));
    } catch (error) {
      if (!isIncusStatus(error, 404)) throw error;
    }
  }

  private async instance(name: string, signal: AbortSignal): Promise<IncusInstance | undefined> {
    try {
      return (await this.request("GET", `${instancePath(name)}?recursion=1`, signal))
        .metadata as IncusInstance;
    } catch (error) {
      if (isIncusStatus(error, 404)) return undefined;
      throw error;
    }
  }

  protected async screenAddress(computer: ComputerRef, { signal }: AdapterContext) {
    const name = instanceName(computer);
    const instance = await this.instance(name, signal);
    if (!instance) throw computerGoneError("Incus", name);
    const address = instanceAddress(instance);
    if (!address) throw new Error("Incus computer has no network address");
    return address;
  }

  /** Reports a confirmed missing or stopped instance as gone, and anything else as it was. */
  private async goneOr(name: string, error: unknown): Promise<unknown> {
    let instance: IncusInstance | undefined;
    try {
      instance = await this.instance(name, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    } catch {
      return error;
    }
    return instance?.status === "Running" ? error : computerGoneError("Incus", name, error);
  }

  private request(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    signal: AbortSignal,
    body?: unknown,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<IncusResponse> {
    return this.client.request(
      method,
      withProject(path, this.project),
      body,
      deadlineSignal(timeoutMs, signal),
    );
  }

  private async waitOperation(
    response: IncusResponse,
    signal: AbortSignal,
    timeoutMs?: number,
  ): Promise<IncusOperation> {
    const path = operationPath(response);
    const deadline = timeoutMs === undefined ? undefined : Date.now() + timeoutMs;
    while (true) {
      const { metadata } = await this.request(
        "GET",
        `${path}/wait?timeout=${OPERATION_WAIT_SECONDS}`,
        signal,
        undefined,
        (OPERATION_WAIT_SECONDS + 10) * 1_000,
      );
      const operation = (metadata ?? {}) as IncusOperation;
      if ((operation.status_code ?? 0) >= 200) return operation;
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new Error(`Incus operation ${path} did not finish in time`);
      }
    }
  }

  protected async *execRaw(
    computer: ComputerRef,
    command: string[],
    signal: AbortSignal,
    timeoutMs: number,
    stdin?: Readable,
    tty = false,
  ): AsyncIterable<RawExecEvent> {
    const name = instanceName(computer);
    let exited = false;
    const connecting: Promise<IncusSocket>[] = [];
    let control: Promise<IncusSocket> | undefined;
    const requests = new AbortController();
    let stdoutSocket: IncusSocket | undefined;
    const channel = new RawExecChannel(
      signal,
      timeoutMs,
      () => {},
      (paused) => {
        // Stdout is its own websocket, so pausing it does not hold stderr or the exit status.
        if (paused) stdoutSocket?.pause();
        else stdoutSocket?.resume();
      },
    );
    const push = (event: RawExecEvent) => channel.push(event);
    const watchStdout = (pending: Promise<IncusSocket>) =>
      pending.then((connected) => {
        stdoutSocket = connected;
        if (channel.stdoutPaused) connected.pause();
        return connected;
      });
    const fail = (error: unknown) => channel.fail(error);
    // A failing input stream (for example a workspace iterator that throws)
    // would otherwise leave the command waiting for input until the timeout.
    stdin?.on("error", fail);

    let operation = "";
    const connect = (secret: string, handlers: Partial<IncusSocketHandlers>) => {
      const socket = this.client.websocket(
        withProject(`${operation}/websocket?secret=${encodeURIComponent(secret)}`, this.project),
        {
          message: handlers.message ?? (() => {}),
          close: handlers.close ?? (() => {}),
          error: fail,
        },
      );
      connecting.push(socket);
      return socket;
    };

    const session = async () => {
      let started: IncusResponse;
      try {
        started = await this.request("POST", `${instancePath(name)}/exec`, requests.signal, {
          // Commands do not descend from the image's command, so each sets this itself.
          command: ["setpriv", "--no-new-privs", "--", ...command],
          "wait-for-websocket": true,
          interactive: tty,
          user: IMAGE_USER,
          group: IMAGE_USER,
          cwd: WORKSPACE,
          ...(tty ? { width: 120, height: 40 } : {}),
        });
      } catch (error) {
        throw await this.goneOr(name, error);
      }
      operation = operationPath(started);
      const fds = (started.metadata as IncusOperation | undefined)?.metadata?.fds ?? {};
      /** Connects one of the exec's streams; `ended` settles when its output is complete. */
      const stream = (
        fd: string,
        message?: (data: Buffer, binary: boolean, end: () => void) => void,
      ) => {
        const secret = fds[fd];
        if (!secret) throw new Error(`Incus exec did not offer stream ${fd}`);
        let end!: () => void;
        const ended = new Promise<void>((resolve) => (end = resolve));
        const socket = connect(secret, {
          ...(message ? { message: (data, binary) => message(data, binary, end) } : {}),
          close: end,
        });
        return { socket, ended };
      };
      let outputs: Promise<unknown>;
      if (tty) {
        // One stream carries both directions. Incus marks the end of output with an empty
        // text frame and finishes the command once the client closes that stream.
        const terminal = stream("0", (data, binary, end) => {
          if (data.byteLength) push({ type: "stdout", data });
          else if (!binary) end();
        });
        control = stream("control").socket;
        const [input] = await Promise.all([watchStdout(terminal.socket), control]);
        outputs = terminal.ended.then(() => input.close());
      } else {
        // Incus ends these streams with the empty text frame it uses for a terminal, then
        // keeps them open for the client to close, so the frame ends the output.
        const out = stream("1", (data, binary, end) => {
          if (data.byteLength) push({ type: "stdout", data });
          else if (!binary) end();
        });
        const err = stream("2", (data, binary, end) => {
          if (data.byteLength) push({ type: "stderr", data });
          else if (!binary) end();
        });
        control = stream("control").socket;
        const [input] = await Promise.all([
          stream("0").socket,
          watchStdout(out.socket),
          err.socket,
          control,
        ]);
        outputs = Promise.all([out.ended, err.ended]);
        if (stdin) {
          for await (const chunk of stdin) {
            if (channel.done) return;
            await input.send(Buffer.from(chunk as Uint8Array));
          }
        }
        // Closing the input stream is how the command sees the end of its input.
        input.close();
      }
      await outputs;
      const result = await this.waitOperation(started, requests.signal);
      exited = true;
      channel.finish(exitCode(result));
    };

    try {
      if (!channel.done) session().catch(fail);
      yield* channel.drain();
      if (channel.failure) throw channel.failure;
    } finally {
      channel.close();
      requests.abort();
      stdin?.destroy();
      void closeStreams(connecting, exited ? undefined : control);
    }
  }
}

/**
 * Closes an exec's streams, including any still connecting. A command that has not finished is
 * sent SIGTERM first, and its streams stay open while the timeout wrapper stops its process group.
 */
async function closeStreams(
  connecting: Promise<IncusSocket>[],
  control: Promise<IncusSocket> | undefined,
): Promise<void> {
  const opened = (await Promise.allSettled(connecting)).flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  if (control) {
    await control
      .then((socket) => socket.send(JSON.stringify({ command: "signal", signal: 15 })))
      .catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, TERMINATE_GRACE_MS).unref());
  }
  for (const socket of opened) socket.close();
}

/** undici for requests and ws for exec streams, both authenticated by the client certificate. */
class IncusHttpClient implements IncusClient {
  private readonly base: URL;
  private readonly tls: ConnectionOptions;
  private agent: Agent | undefined;
  private socketAgent: HttpsAgent | undefined;

  constructor(options: IncusSandboxOptions) {
    this.base = new URL(options.url);
    if (this.base.protocol !== "https:") throw new Error("the Incus API address must use https");
    this.tls = incusTlsOptions(options);
  }

  async request(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body: unknown,
    signal: AbortSignal,
  ): Promise<IncusResponse> {
    this.agent ??= new Agent({ connect: this.tls });
    const response = await httpRequest(new URL(path, this.base), {
      method,
      dispatcher: this.agent,
      signal,
      ...(body === undefined
        ? {}
        : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    });
    const text = await response.body.text();
    let parsed: {
      type?: string;
      error?: string;
      error_code?: number;
      metadata?: unknown;
      operation?: string;
    };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new IncusError(`Incus returned HTTP ${response.statusCode}`, response.statusCode);
    }
    if (parsed.type === "error" || response.statusCode >= 400) {
      throw new IncusError(
        parsed.error || `Incus returned HTTP ${response.statusCode}`,
        parsed.error_code || response.statusCode,
      );
    }
    return { metadata: parsed.metadata, operation: parsed.operation || undefined };
  }

  websocket(path: string, handlers: IncusSocketHandlers): Promise<IncusSocket> {
    const url = new URL(path, this.base);
    url.protocol = "wss:";
    return new Promise((resolve, reject) => {
      this.socketAgent ??= new HttpsAgent(this.tls);
      const socket = new WebSocket(url, {
        agent: this.socketAgent,
        handshakeTimeout: REQUEST_TIMEOUT_MS,
      });
      let open = false;
      socket.on("message", (data, binary) => handlers.message(toBuffer(data), binary));
      socket.on("close", () => handlers.close());
      socket.on("error", (error) => (open ? handlers.error(error) : reject(error)));
      socket.once("open", () => {
        open = true;
        resolve({
          send: (data) =>
            new Promise((sent, failed) =>
              socket.send(data, (error) => (error ? failed(error) : sent())),
            ),
          close: () => {
            if (socket.readyState === WebSocket.OPEN) socket.close(1000);
            else if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
          },
          pause: () => {
            socket.pause();
          },
          resume: () => {
            socket.resume();
          },
        });
      });
    });
  }
}

/** Client certificate authentication, and an exact pin of the server certificate when given. */
export function incusTlsOptions(
  options: Pick<IncusSandboxOptions, "clientCert" | "clientKey" | "serverCert">,
): ConnectionOptions {
  const serverCert = options.serverCert?.trim();
  if (!serverCert) return { cert: options.clientCert, key: options.clientKey };
  // Incus generates a self-signed certificate whose names rarely match the address clients
  // use. Trust exactly that certificate, as `incus remote add` does.
  const pinned = new X509Certificate(serverCert).raw;
  return {
    cert: options.clientCert,
    key: options.clientKey,
    ca: serverCert,
    checkServerIdentity: (_host, peer) =>
      peer.raw?.equals(pinned)
        ? undefined
        : new Error("the Incus server presented a different certificate than the configured one"),
  };
}

/** Splits a registry image reference into the OCI server and image name Incus expects. */
export function ociImageSource(image: string): { server: string; alias: string } {
  const slash = image.indexOf("/");
  const registry = slash > 0 ? image.slice(0, slash) : "";
  if (registry.includes(".") || registry.includes(":") || registry === "localhost") {
    return { server: `https://${registry}`, alias: image.slice(slash + 1) };
  }
  return { server: "https://docker.io", alias: image };
}

function instanceName(computer: ComputerRef): string {
  return computer.providerRef || computer.id;
}

function instancePath(name: string): string {
  return `/1.0/instances/${encodeURIComponent(name)}`;
}

function withProject(path: string, project: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}project=${encodeURIComponent(project)}`;
}

function operationPath(response: IncusResponse): string {
  const path = response.operation;
  if (!path || !/^\/1\.0\/operations\/[A-Za-z0-9-]+$/.test(path)) {
    throw new Error("Incus did not return an operation");
  }
  return path;
}

function expectSuccess(operation: IncusOperation) {
  if (operation.status_code !== 200) {
    throw new Error(
      operation.err || `Incus operation ended with ${operation.status ?? "no status"}`,
    );
  }
}

function exitCode(operation: IncusOperation): number {
  const code = operation.metadata?.return;
  if (Number.isSafeInteger(code) && code! >= 0 && code! <= 255) return code!;
  return operation.status_code === 200 ? 0 : 1;
}

/** The instance's first global IPv4 address, or its first global IPv6 address. */
function instanceAddress(instance: IncusInstance): string | undefined {
  const addresses = Object.entries(instance.state?.network ?? {})
    .filter(([device]) => device !== "lo")
    .flatMap(([, network]) => network.addresses ?? [])
    .filter((entry) => entry.scope === "global" && entry.address);
  return (
    addresses.find((entry) => entry.family === "inet")?.address ??
    addresses.find((entry) => entry.family === "inet6")?.address
  );
}

function isIncusStatus(error: unknown, status: number): boolean {
  return error instanceof IncusError && error.status === status;
}

function toBuffer(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}
