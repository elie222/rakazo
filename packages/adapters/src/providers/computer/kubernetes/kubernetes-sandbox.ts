import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { PassThrough } from "node:stream";
import type {
  ConfigurationOptions,
  CoreV1Api,
  Exec,
  V1Pod,
  V1PodSpec,
  V1Status,
} from "@kubernetes/client-node";
import type {
  AdapterContext,
  ComputerRef,
  PageBrowserCommand,
  PageBrowserResult,
} from "@rakazo/adapter-kit";
import { SandboxUnavailableError, SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { deadlineSignal } from "@rakazo/core";
import { COMPUTER_CACHE_ENV } from "@rakazo/core/node/desktop-runtime";
import { bestEffort } from "@rakazo/logging";
import type { RawExecEvent } from "../../../computers/sandbox/exec-computer.js";
import {
  RawExecChannel,
  COMPUTER_IMAGE_WORKSPACE as WORKSPACE,
} from "../../../computers/sandbox/exec-computer.js";
import {
  ImageComputerSandbox,
  READY_PORT,
} from "../../../computers/sandbox/image-computer-sandbox.js";
import { deleteUnreferencedMachine } from "../../../computers/sandbox/sandbox-cleanup.js";
import { computerGoneError } from "../../../computers/sandbox/sandbox-errors.js";
import { LOST_NODE_TOLERATIONS } from "./kubernetes-lost-node.js";

const DEFAULT_NAMESPACE = "rakazo-sandboxes";
// The Compose stack's default image. Pin a digest with KUBERNETES_SANDBOX_COMPUTER_IMAGE in
// production so every pod runs the image the API was tested against.
const DEFAULT_COMPUTER_IMAGE = "ghcr.io/elie222/rakazo/computer:edge";
const DEFAULT_READY_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Ends the scan in the pod too, so a slow one cannot outlive the caller's wait. */
const STORAGE_SCAN_TIMEOUT_MS = 5_000;
const POD_GRACE_SECONDS = 10;
/** Covers the grace period and the kubelet reporting the container gone. */
const MOUNTED_STOP_TIMEOUT_MS = 30_000;
const CONTAINER_NAME = "computer";
// Names the bot that owns a computer pod. A pod carrying another bot's value is
// never reused or replaced.
const BOT_ID_LABEL = "rakazo-bot-id";
const HOME_VOLUME = "home";
export interface KubernetesSandboxOptions {
  namespace?: string;
  runtimeClassName?: string;
  computerImage?: string;
  cpuLimit?: string;
  memoryLimit?: string;
  /** Kubernetes evicts a pod that writes more than this, losing files not yet saved. */
  ephemeralStorageLimit?: string;
  podAnnotations?: Record<string, string>;
  podLabels?: Record<string, string>;
  readyTimeoutMs?: number;
  /** `host:allowed port:blocked port`; the image starts nothing until only the first answers. */
  networkCheck?: string;
  /**
   * Claim in the sandbox namespace that holds the Rakazo data directory. When
   * set, each Computer mounts only its own `homes/<bot id>` directory at the
   * workspace, so the home persists in place and is never copied in or out.
   * The claim's volume is ReadWriteOnce, so the pod must also be placed with
   * the pods named by `homeColocateNamespace` and `homeColocateLabels`.
   */
  homeClaim?: string;
  homeColocateNamespace?: string;
  homeColocateLabels?: Record<string, string>;
}

export interface KubernetesSandboxSdk {
  core: Pick<CoreV1Api, "createNamespacedPod" | "deleteNamespacedPod" | "readNamespacedPod">;
  exec: Pick<Exec, "exec">;
}

type ExecSocket = Awaited<ReturnType<KubernetesSandboxSdk["exec"]["exec"]>>;

/**
 * `client-node` writes each stdout frame and ignores `write()`'s return value, so a paused
 * stream only stops this process from queueing more. Pausing the exec socket stops the
 * websocket from reading further frames. Resume the stream first so bytes already accepted
 * can drain, then the socket.
 */
function setStdoutPressure(paused: boolean, stdout: PassThrough, socket: ExecSocket | undefined) {
  if (paused) {
    if (!stdout.destroyed) stdout.pause();
    socket?.pause();
    return;
  }
  if (!stdout.destroyed) stdout.resume();
  socket?.resume();
}

// client-node's handleStandardInput sends every stdin chunk and never reads
// bufferedAmount, so a slow exec socket queues the unread stream in this process.
// 4 MiB covers a burst of 256 KiB tar chunks and stays far under the worker limit.
// Resume at half so a socket that is still flushing is not toggled on every chunk.
const STDIN_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const STDIN_LOW_WATER_BYTES = STDIN_HIGH_WATER_BYTES / 2;
const STDIN_PRESSURE_POLL_MS = 10;

function socketBufferedAmount(socket: ExecSocket): number {
  const amount = socket.bufferedAmount;
  return typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? amount : 0;
}

function isStdinChunk(chunk: unknown): chunk is string | Uint8Array {
  return typeof chunk === "string" || chunk instanceof Uint8Array;
}

/**
 * Writes `source` into `sink` only while the exec socket has room. `sink` is the stream passed
 * to client-node, which frames each chunk and, when that stream ends, sends the v5 CloseStream
 * instead of closing the socket. Pausing `source` stops the producer; abort, timeout and failure
 * destroy it so a paused import does not wait out the bulk-transfer deadline.
 *
 * With `holdStdinOpen`, the pump leaves `sink` open after `source` ends: some exec proxies
 * (v4-only WebSocket servers) cannot carry a stdin close-frame, and there ending the stream
 * closes the whole socket, so the command's exit status never arrives. Every such command
 * terminates on its own (exact-length read or tar's end-of-archive marker) and reports status
 * on the normal channel. The pump still stops pulling from `source` once it ends, so the
 * producer's `finally` runs as before.
 */
function pumpExecStdin(
  source: Readable,
  sink: PassThrough,
  socket: ExecSocket,
  done: () => boolean,
  fail: (error: unknown) => void,
  holdStdinOpen?: boolean,
): () => void {
  let stopped = false;
  let poll: ReturnType<typeof setInterval> | undefined;

  const clearPoll = () => {
    if (poll === undefined) return;
    clearInterval(poll);
    poll = undefined;
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearPoll();
    source.off("data", onData);
    source.off("end", onEnd);
    source.off("error", onError);
    sink.off("drain", onSinkDrain);
  };

  const watchSocket = () => {
    if (poll !== undefined || stopped) return;
    poll = setInterval(() => {
      if (stopped || done() || source.destroyed) {
        stop();
        return;
      }
      if (socketBufferedAmount(socket) > STDIN_LOW_WATER_BYTES) return;
      clearPoll();
      if (source.isPaused()) source.resume();
    }, STDIN_PRESSURE_POLL_MS);
    poll.unref();
  };

  const onSinkDrain = () => {
    if (stopped || done() || source.destroyed) return;
    if (socketBufferedAmount(socket) > STDIN_LOW_WATER_BYTES) {
      watchSocket();
      return;
    }
    if (source.isPaused()) source.resume();
  };

  const writeChunk = (chunk: string | Uint8Array) => {
    if (stopped || sink.destroyed || sink.writableEnded) return;
    let accepted = true;
    try {
      accepted = sink.write(chunk);
    } catch (error) {
      stop();
      if (!done()) fail(error);
      return;
    }
    if (!accepted) {
      source.pause();
      sink.once("drain", onSinkDrain);
      return;
    }
    if (socketBufferedAmount(socket) >= STDIN_HIGH_WATER_BYTES) {
      source.pause();
      watchSocket();
    }
  };

  const onData = (chunk: unknown) => {
    if (stopped || done()) {
      stop();
      return;
    }
    if (!isStdinChunk(chunk)) {
      stop();
      fail(new Error("Kubernetes exec stdin chunk is not bytes"));
      return;
    }
    writeChunk(chunk);
  };

  const onEnd = () => {
    if (stopped) return;
    stopped = true;
    clearPoll();
    source.off("data", onData);
    source.off("end", onEnd);
    source.off("error", onError);
    sink.off("drain", onSinkDrain);
    // Held-open stdin never signals end-of-stream: the command terminates on its own and
    // reports status, and the socket closes with the exec (see pumpExecStdin).
    if (!holdStdinOpen && !sink.destroyed && !sink.writableEnded) sink.end();
  };

  const onError = () => {
    stop();
  };

  source.on("data", onData);
  source.on("end", onEnd);
  source.on("error", onError);
  return stop;
}

/** Resolves once `stream` has emitted the bytes it already accepted, or has been destroyed. */
function whenStreamRead(stream: PassThrough): Promise<void> {
  if (stream.readableEnded || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      stream.off("end", done);
      stream.off("close", done);
      resolve();
    };
    stream.on("end", done);
    stream.on("close", done);
  });
}

export class KubernetesSandboxProvider extends ImageComputerSandbox {
  private readonly namespace: string;
  private readonly runtimeClassName: string | undefined;
  private readonly computerImage: string;
  private readonly cpuLimit: string | undefined;
  private readonly memoryLimit: string | undefined;
  private readonly ephemeralStorageLimit: string | undefined;
  private readonly podAnnotations: Record<string, string>;
  private readonly podLabels: Record<string, string>;
  private readonly readyTimeoutMs: number;
  private readonly networkCheck: string;
  private readonly homeClaim: string | undefined;
  private readonly homeColocateNamespace: string | undefined;
  private readonly homeColocateLabels: Record<string, string>;
  private clientsValue: KubernetesSandboxSdk | undefined;

  constructor(options: KubernetesSandboxOptions = {}, clients?: KubernetesSandboxSdk) {
    super("kubernetes", "Kubernetes");
    this.namespace = options.namespace?.trim() || DEFAULT_NAMESPACE;
    this.runtimeClassName = options.runtimeClassName?.trim() || undefined;
    this.computerImage = options.computerImage?.trim() || DEFAULT_COMPUTER_IMAGE;
    this.cpuLimit = options.cpuLimit?.trim() || undefined;
    this.memoryLimit = options.memoryLimit?.trim() || undefined;
    this.ephemeralStorageLimit = options.ephemeralStorageLimit?.trim() || undefined;
    this.podAnnotations = { ...options.podAnnotations };
    this.podLabels = { ...options.podLabels };
    this.readyTimeoutMs = positiveInteger(options.readyTimeoutMs, DEFAULT_READY_TIMEOUT_MS);
    this.networkCheck = options.networkCheck?.trim() ?? "";
    this.homeClaim = options.homeClaim?.trim() || undefined;
    this.homeColocateNamespace = options.homeColocateNamespace?.trim() || undefined;
    this.homeColocateLabels = { ...options.homeColocateLabels };
    if (
      this.homeClaim &&
      (!this.homeColocateNamespace || Object.keys(this.homeColocateLabels).length === 0)
    ) {
      throw new Error("a mounted Kubernetes home requires a pod-affinity namespace and labels");
    }
    this.clientsValue = clients;
  }

  protected override persistentHome(): boolean {
    return this.homeClaim !== undefined;
  }

  async provision(
    request: {
      botId: string;
      homePath: string;
      providerRef?: string;
      providerKind?: ComputerRef["kind"];
      resumeOnly?: boolean;
    },
    context: AdapterContext,
  ): Promise<ComputerRef> {
    context.signal.throwIfAborted();
    const podName =
      request.providerKind === "kubernetes" && request.providerRef
        ? request.providerRef
        : podNameForBot(request.botId);
    let pod = await this.readPod(podName, context.signal);
    if (pod && pod.metadata?.labels?.[BOT_ID_LABEL] !== request.botId) {
      throw new Error(`Kubernetes pod ${podName} belongs to another bot`);
    }

    if (pod && !pod.metadata?.deletionTimestamp && !isTerminalPod(pod) && containerExited(pod)) {
      await this.deletePod(podName, context.signal, true, pod.metadata?.uid);
      await this.waitForDeletion(podName, context.signal);
      if (request.resumeOnly && !podMountsHome(pod, request.botId, this.homeClaim)) {
        throw computerGoneError("Kubernetes", podName);
      }
      pod = undefined;
    }
    if (
      request.resumeOnly &&
      (!pod || pod.metadata?.deletionTimestamp || isTerminalPod(pod)) &&
      (!this.homeClaim || (pod && !podMountsHome(pod, request.botId, this.homeClaim)))
    ) {
      throw computerGoneError("Kubernetes", podName);
    }

    if (pod?.metadata?.deletionTimestamp) {
      // A lost node never confirms the deletion. Only the server writes a copied home, so the old
      // container cannot touch it; one with a mounted home may still be writing, so wait for it.
      if (!podMountsHome(pod, request.botId, undefined)) {
        await this.deletePod(podName, context.signal, false, pod.metadata.uid);
      }
      await this.waitForDeletion(podName, context.signal);
      pod = undefined;
    }

    // Keep an unmounted live pod until the normal checkpoint and stop save its files.
    // The next fresh pod will mount that saved home.
    if (pod && isTerminalPod(pod)) {
      await this.deletePod(podName);
      await this.waitForDeletion(podName, context.signal);
      pod = undefined;
    }

    let fresh = false;
    try {
      if (!pod) {
        try {
          await this.request(context.signal, (core, options) =>
            core.createNamespacedPod(
              { namespace: this.namespace, body: this.pod(podName, request.botId) },
              options,
            ),
          );
          fresh = true;
        } catch (error) {
          if (!isApiStatus(error, 409)) {
            // A failed request can still have created the pod. Reconcile independently of
            // run cancellation so an accepted create enters the normal failed-start cleanup.
            const accepted = await bestEffort(
              "reconcile a failed Kubernetes pod create",
              this.readPod(podName, AbortSignal.timeout(REQUEST_TIMEOUT_MS)),
            );
            fresh = accepted?.metadata?.labels?.[BOT_ID_LABEL] === request.botId;
            throw error;
          }
          const existing = await this.readPod(podName, context.signal);
          if (existing?.metadata?.labels?.[BOT_ID_LABEL] !== request.botId) {
            throw new Error(`Kubernetes pod ${podName} belongs to another bot`);
          }
          if (request.resumeOnly && !podMountsHome(existing, request.botId, this.homeClaim))
            throw computerGoneError("Kubernetes", podName);
        }
      }

      await this.waitForReady(podName, context.signal);
    } catch (error) {
      if (fresh) {
        // Not recorded for a later delete: the pod carries its bot's fixed name, so that bot's
        // next start reuses or deletes it, and a late delete by name could take the pod that
        // start is reusing.
        await deleteUnreferencedMachine(
          undefined,
          { provider: "kubernetes", machineId: podName },
          (signal) => this.deletePod(podName, signal, this.homeClaim !== undefined),
        );
      }
      throw error;
    }
    return {
      id: podName,
      botId: request.botId,
      kind: "kubernetes",
      providerRef: podName,
      fresh,
    };
  }

  async isRunning(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (computer.kind !== "kubernetes") return false;
    const pod = await this.activePod(computer, context.signal);
    return pod?.status?.phase === "Running";
  }

  async hasMountedHome(computer: ComputerRef, context: AdapterContext): Promise<boolean> {
    if (computer.kind !== "kubernetes") return false;
    // Checked even with no claim configured: a pod started with one still mounts the home
    // until it stops, and exporting over that directory would delete its live files.
    const pod = await this.readPod(
      computer.providerRef || podNameForBot(computer.botId),
      context.signal,
    );
    return !!pod && podMountsHome(pod, computer.botId, this.homeClaim);
  }

  /** Read from the pod itself, so a limit the namespace's LimitRange set counts too. */
  async storageCap(computer: ComputerRef, context: AdapterContext) {
    const pod = await this.readPod(this.podId(computer), context.signal);
    const limit = pod?.spec?.containers.find((entry) => entry.name === CONTAINER_NAME)?.resources
      ?.limits?.["ephemeral-storage"];
    const limitBytes = limit === undefined ? undefined : quantityBytes(limit);
    if (!pod || !limitBytes) return undefined;
    // The places the image's user can write. A mounted home is on its own volume, not the pod's.
    const written = podMountsHome(pod, computer.botId, undefined)
      ? ["/tmp", "/var/tmp"]
      : [WORKSPACE, "/tmp", "/var/tmp"];
    // du exits 1 over a file it may not read or that vanished; its total still stands.
    const { stdout } = await this.shell.run(
      computer,
      ["du", "-skxc", ...written],
      context,
      STORAGE_SCAN_TIMEOUT_MS,
    );
    const total = /^(\d+)\s+total$/m.exec(stdout)?.[1];
    return total === undefined ? undefined : { usedBytes: BigInt(total) * 1024n, limitBytes };
  }

  protected async relayBindHost(computer: ComputerRef, context: AdapterContext) {
    const pod = await this.readPod(this.podId(computer), context.signal);
    return pod?.status?.podIP?.includes(":") ? "::" : "0.0.0.0";
  }

  protected async screenAddress(computer: ComputerRef, context: AdapterContext) {
    const pod = await this.readPod(this.podId(computer), context.signal);
    const podIp = pod?.status?.podIP;
    if (!podIp) throw new Error("Kubernetes computer has no pod IP");
    return podIp;
  }

  protected override async screenControlFailure(
    computer: ComputerRef,
    error: unknown,
    context: AdapterContext,
  ): Promise<unknown> {
    let pod: V1Pod | undefined;
    try {
      pod = await this.activePod(computer, context.signal);
    } catch {
      return error;
    }
    if (pod) return error;
    return computerGoneError("Kubernetes", this.podId(computer), error);
  }

  async stop(computer: ComputerRef, context: AdapterContext): Promise<void> {
    await this.shutDown(computer, context);
  }

  async destroy(computer: ComputerRef, context: AdapterContext): Promise<void> {
    await this.shutDown(computer, context);
  }

  /**
   * A mounted home is live server data, so its browsers close first and the pod keeps its name
   * until the container has stopped: a replacement waits for it instead of writing beside it.
   */
  private async shutDown(computer: ComputerRef, context: AdapterContext): Promise<void> {
    const name = this.podId(computer);
    const pod = await this.readPod(name, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    if (!pod) return;
    if (!podMountsHome(pod, computer.botId, undefined)) {
      await this.deletePod(name);
      return;
    }
    if (pod.status?.phase === "Running" && !pod.metadata?.deletionTimestamp) {
      await bestEffort(
        "close browsers before stopping a Kubernetes computer",
        this.desktops.stopBrowsers(computer, {
          ...context,
          signal: AbortSignal.timeout(MOUNTED_STOP_TIMEOUT_MS),
        }),
      );
    }
    await this.deletePod(name, undefined, true);
    // The delete is accepted, so a slow node does not fail the stop; the next start waits too.
    await bestEffort(
      "wait for a stopped Kubernetes computer",
      this.waitForDeletion(name, AbortSignal.timeout(MOUNTED_STOP_TIMEOUT_MS)),
    );
  }

  /**
   * The page tools on the computer's Chrome, through the image's `rakazo-page-browser` helper.
   * Exec-over-pod carries the request on stdin, so `browser_act` fills a saved login without
   * the value reaching argv. This also tells the run the page tools exist: the tool selection
   * offers them only when a provider implements `pageBrowser`.
   */
  async pageBrowser(
    computer: ComputerRef,
    request: PageBrowserCommand,
    context: AdapterContext,
  ): Promise<PageBrowserResult> {
    return this.desktops.pageBrowser(computer, request, context);
  }

  private async clients(): Promise<KubernetesSandboxSdk> {
    if (this.clientsValue) return this.clientsValue;
    const kubernetes = await loadKubernetes();
    if (this.clientsValue) return this.clientsValue;
    const config = new kubernetes.KubeConfig();
    config.loadFromDefault();
    this.clientsValue = {
      core: config.makeApiClient(kubernetes.CoreV1Api),
      exec: new kubernetes.Exec(config),
    };
    return this.clientsValue;
  }

  private pod(name: string, botId: string): V1Pod {
    const limits = {
      ...(this.cpuLimit ? { cpu: this.cpuLimit } : {}),
      ...(this.memoryLimit ? { memory: this.memoryLimit } : {}),
      ...(this.ephemeralStorageLimit ? { "ephemeral-storage": this.ephemeralStorageLimit } : {}),
    };
    return {
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name,
        namespace: this.namespace,
        annotations: this.podAnnotations,
        labels: {
          ...this.podLabels,
          "app.kubernetes.io/name": "rakazo-computer",
          [BOT_ID_LABEL]: botId,
        },
      },
      spec: {
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        restartPolicy: "Never",
        terminationGracePeriodSeconds: POD_GRACE_SECONDS,
        ...(this.homeClaim ? this.homeSpec(botId) : { tolerations: LOST_NODE_TOLERATIONS }),
        ...(this.runtimeClassName ? { runtimeClassName: this.runtimeClassName } : {}),
        containers: [
          {
            name: CONTAINER_NAME,
            image: this.computerImage,
            env: [
              ...Object.entries(COMPUTER_CACHE_ENV).map(([name, value]) => ({ name, value })),
              { name: "VNC_RESOLUTION", value: "1280x800" },
              { name: "RAKAZO_NETWORK_CHECK", value: this.networkCheck },
            ],
            ports: [{ name: "screen", containerPort: READY_PORT, protocol: "TCP" }],
            // Matches the Docker computer: no capabilities, no privilege escalation, default seccomp.
            securityContext: {
              runAsNonRoot: true,
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
              seccompProfile: { type: "RuntimeDefault" },
            },
            readinessProbe: {
              tcpSocket: { port: READY_PORT },
              initialDelaySeconds: 1,
              periodSeconds: 1,
              timeoutSeconds: 1,
              failureThreshold: Math.ceil(this.readyTimeoutMs / 1_000),
            },
            ...(this.homeClaim
              ? {
                  volumeMounts: [
                    { name: HOME_VOLUME, mountPath: WORKSPACE, subPath: homeSubPath(botId) },
                  ],
                }
              : {}),
            ...(Object.keys(limits).length ? { resources: { limits } } : {}),
          },
        ],
      },
    };
  }

  private homeSpec(botId: string): Pick<V1PodSpec, "volumes" | "securityContext" | "affinity"> {
    homeSubPath(botId);
    return {
      volumes: [{ name: HOME_VOLUME, persistentVolumeClaim: { claimName: this.homeClaim! } }],
      // The Computer image runs as uid 1000, the owner of the application data.
      securityContext: { fsGroup: 1000, fsGroupChangePolicy: "OnRootMismatch" },
      affinity: {
        podAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: [
            {
              namespaces: [this.homeColocateNamespace!],
              labelSelector: { matchLabels: this.homeColocateLabels },
              topologyKey: "kubernetes.io/hostname",
            },
          ],
        },
      },
    };
  }

  private podId(computer: ComputerRef): string {
    return computer.providerRef || computer.id;
  }

  private async activePod(computer: ComputerRef, signal: AbortSignal) {
    const name = this.podId(computer);
    const pod = await this.readPod(name, signal);
    if (!pod || pod.metadata?.deletionTimestamp || isTerminalPod(pod)) return undefined;
    if (!containerExited(pod)) return pod;
    // A sidecar can keep the pod alive after the computer exits. Callers forget gone pods.
    if (pod.metadata?.labels?.[BOT_ID_LABEL] !== computer.botId) {
      throw new Error(`Kubernetes pod ${name} belongs to another bot`);
    }
    await this.deletePod(name, signal, true, pod.metadata?.uid);
    return undefined;
  }

  private async readPod(name: string, signal: AbortSignal): Promise<V1Pod | undefined> {
    try {
      return await this.request(signal, (core, options) =>
        core.readNamespacedPod({ name, namespace: this.namespace }, options),
      );
    } catch (error) {
      if (isApiStatus(error, 404)) return undefined;
      throw error;
    }
  }

  private async request<T>(
    signal: AbortSignal,
    call: (core: KubernetesSandboxSdk["core"], options: ConfigurationOptions) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const requestSignal = deadlineSignal(REQUEST_TIMEOUT_MS, signal);
    const request = Promise.all([loadKubernetes(), this.clients()]).then(
      ([{ Observable }, clients]) =>
        call(clients.core, {
          middlewareMergeStrategy: "append",
          middleware: [
            {
              pre: (request) => {
                request.setSignal(requestSignal);
                return new Observable(Promise.resolve(request));
              },
              post: (response) => new Observable(Promise.resolve(response)),
            },
          ],
        }),
    );
    const result = await abortableRequest(request, requestSignal);
    signal.throwIfAborted();
    return result;
  }

  private async waitForReady(name: string, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutMs;
    while (true) {
      let pod: V1Pod | undefined;
      try {
        pod = await this.readPod(name, signal);
      } catch (error) {
        // An API server that is briefly away says nothing about the pod, so keep waiting for it.
        if (signal.aborted || isApiRefusal(error)) throw error;
        if (Date.now() >= deadline) throw new SandboxUnavailableError({ cause: error });
        await abortableDelay(500, signal);
        continue;
      }
      if (!pod) throw new Error(`Kubernetes pod ${name} disappeared while starting`);
      if (pod.metadata?.deletionTimestamp) throw computerGoneError("Kubernetes", name);
      if (isTerminalPod(pod)) {
        throw new Error(`Kubernetes pod ${name} entered phase ${pod.status?.phase ?? "Unknown"}`);
      }
      if (containerExited(pod))
        throw new Error(`Kubernetes pod ${name} lost its computer container`);
      if (
        pod.status?.phase === "Running" &&
        pod.status.conditions?.some(
          (condition) => condition.type === "Ready" && condition.status === "True",
        )
      ) {
        return;
      }
      if (Date.now() >= deadline) {
        const reason = podWaitingReason(pod);
        throw new SandboxUnavailableError({
          cause: new Error(
            `Kubernetes pod ${name} did not become ready within ${this.readyTimeoutMs} ms${reason ? `: ${reason}` : ""}`,
          ),
        });
      }
      await abortableDelay(500, signal);
    }
  }

  private async waitForDeletion(name: string, signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutMs;
    while (await this.readPod(name, signal)) {
      if (Date.now() >= deadline) throw new Error(`Kubernetes pod ${name} was not deleted`);
      await abortableDelay(500, signal);
    }
  }

  /**
   * Cancellation must not skip cleanup, so a caller passes only a deadline of its own. Without
   * `graceful` the pod's name is free at once, even while its container is still stopping.
   */
  private async deletePod(
    name: string,
    signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    graceful = false,
    uid?: string,
  ): Promise<void> {
    const gracePeriodSeconds = graceful ? POD_GRACE_SECONDS : 0;
    try {
      await this.request(signal, (core, options) =>
        core.deleteNamespacedPod(
          {
            name,
            namespace: this.namespace,
            gracePeriodSeconds,
            propagationPolicy: "Background",
            // Kubernetes ignores the parameters above when a request has a body.
            ...(uid && { body: { gracePeriodSeconds, preconditions: { uid } } }),
          },
          options,
        ),
      );
    } catch (error) {
      if (!isApiStatus(error, 404)) throw error;
    }
  }

  protected async *execRaw(
    computer: ComputerRef,
    command: string[],
    signal: AbortSignal,
    timeoutMs: number,
    stdin?: Readable,
    tty = false,
    holdStdinOpen?: boolean,
  ): AsyncIterable<RawExecEvent> {
    let socket: ExecSocket | undefined;
    const stdout = new PassThrough();
    const stderr = tty ? undefined : new PassThrough();
    const probe = new AbortController();
    const channel = new RawExecChannel(
      signal,
      timeoutMs,
      () => {
        probe.abort();
        socket?.close();
      },
      (paused) => setStdoutPressure(paused, stdout, socket),
    );
    stdout.on("data", (data: Buffer) => channel.push({ type: "stdout", data: Buffer.from(data) }));
    stderr?.on("data", (data: Buffer) => channel.push({ type: "stderr", data: Buffer.from(data) }));
    const fail = (error: unknown) => channel.fail(error);
    // client-node ends stdout and reports status in the same turn, and it ignores write()'s
    // return value. Bytes already sitting in a paused stream must be emitted before the exit,
    // or push drops them once the channel has ended. A status code beats a later close's 1.
    // Abort, timeout and failure have already ended the channel and do not wait here.
    let terminalCode: number | undefined;
    let terminalIsStatus = false;
    const finishWhenFlushed = (code: number, fromStatus: boolean) => {
      if (channel.done) return;
      if (terminalCode !== undefined) {
        if (fromStatus && !terminalIsStatus) {
          terminalCode = code;
          terminalIsStatus = true;
        }
        return;
      }
      terminalCode = code;
      terminalIsStatus = fromStatus;
      const streams: PassThrough[] = [stdout];
      if (stderr) streams.push(stderr);
      for (const stream of streams) {
        if (!stream.destroyed && !stream.writableEnded) stream.end();
      }
      void Promise.all(streams.map((stream) => whenStreamRead(stream))).then(() => {
        if (!channel.done && terminalCode !== undefined) channel.finish(terminalCode);
      });
    };
    // A failing input stream (for example a workspace iterator that throws)
    // would otherwise leave the exec waiting for input until the timeout.
    stdin?.on("error", fail);
    // Own the stream client-node reads. Its handler is attached inside exec() and sends every
    // chunk immediately, so the caller's stream is pumped only while the socket has room.
    const stdinSink = stdin ? new PassThrough() : undefined;
    stdinSink?.on("error", fail);
    let releaseStdin: (() => void) | undefined;
    try {
      if (!channel.done) {
        const connecting = this.clients().then((clients) =>
          clients.exec.exec(
            this.namespace,
            this.podId(computer),
            CONTAINER_NAME,
            command,
            stdout,
            stderr ?? null,
            stdinSink ?? null,
            tty,
            (status) => finishWhenFlushed(exitCode(status), true),
          ),
        );
        await Promise.race([
          connecting.then(
            (connected) => {
              socket = connected;
              if (channel.done) {
                connected.close();
                return;
              }
              // Frames can arrive before `exec` resolves. Catch up if they already filled the queue.
              if (channel.stdoutPaused) connected.pause();
              connected.onclose = (event) => {
                if (channel.done || terminalCode !== undefined) return;
                if (stderr && !stderr.destroyed && !stderr.writableEnded) {
                  const code = event?.code === undefined ? "" : ` (close code ${event.code})`;
                  const reason = event?.reason ? `: ${event.reason}` : "";
                  stderr.write(
                    `Kubernetes exec connection closed before the command reported a status${code}${reason}\n`,
                  );
                }
                finishWhenFlushed(1, false);
              };
              connected.onerror = (event) => fail(execSocketError(event));
              if (stdin && stdinSink) {
                releaseStdin = pumpExecStdin(
                  stdin,
                  stdinSink,
                  connected,
                  () => channel.done,
                  fail,
                  holdStdinOpen,
                );
              }
            },
            async (event) => {
              if (channel.done) return;
              fail(await this.execFailure(computer, execSocketError(event), probe.signal));
            },
          ),
          channel.settled,
        ]);
      }
      yield* channel.drain();
      if (channel.failure) throw channel.failure;
    } finally {
      releaseStdin?.();
      channel.close();
      probe.abort();
      socket?.close();
      stdin?.destroy();
      if (stdinSink && !stdinSink.destroyed) stdinSink.destroy();
      stdout.destroy();
      stderr?.destroy();
    }
  }

  // Only a refused upgrade proves the command never started. A lost status cannot be retried.
  private async execFailure(computer: ComputerRef, failure: unknown, signal: AbortSignal) {
    if (signal.aborted || !(failure instanceof Error)) return failure;
    const status = /^Unexpected server response: (404|5\d\d)\b/.exec(failure.message)?.[1];
    if (!status) return failure;
    try {
      if (!(await this.activePod(computer, signal))) {
        return computerGoneError("Kubernetes", this.podId(computer), failure);
      }
    } catch {
      // An unavailable API cannot confirm that the computer is gone.
      if (signal.aborted) return failure;
    }
    return status === "404"
      ? failure
      : new SandboxUnresponsiveError(failure.message, { cause: failure });
  }
}

/** Pods run with restartPolicy Never, so an exited computer container never runs again. */
function containerExited(pod: V1Pod): boolean {
  const container = pod.status?.containerStatuses?.find((entry) => entry.name === CONTAINER_NAME);
  return container?.state?.terminated !== undefined;
}

/** A socket reports failure with an event whose fields are not enumerable, so it logs as `{}`. */
function execSocketError(event: unknown): unknown {
  const { error, message } = event as { error?: unknown; message?: string };
  return event instanceof Error ? event : (error ?? new Error(message || "Kubernetes exec failed"));
}

const loadKubernetes = () => import("@kubernetes/client-node");

function podNameForBot(botId: string): string {
  const normalized = botId
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 40);
  const hash = createHash("sha256").update(botId).digest("hex").slice(0, 12);
  return `rakazo-${normalized || "bot"}-${hash}`;
}

/** The data directory holds `homes/<bot id>`; a bot id must name exactly one folder. */
function homeSubPath(botId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(botId)) throw new Error("invalid bot id for a mounted home");
  return `homes/${botId}`;
}

/** With no claim configured, any claim counts, so pods started with one keep their mount. */
function podMountsHome(pod: V1Pod, homeKey: string, claimName: string | undefined): boolean {
  const claims = new Set(
    pod.spec?.volumes?.flatMap((entry) => {
      const claim = entry.persistentVolumeClaim?.claimName;
      return claim && (!claimName || claim === claimName) ? [entry.name] : [];
    }),
  );
  const container = pod.spec?.containers?.find((entry) => entry.name === CONTAINER_NAME);
  return (
    container?.volumeMounts?.some(
      (mount) =>
        claims.has(mount.name) &&
        mount.mountPath === WORKSPACE &&
        mount.subPath === `homes/${homeKey}`,
    ) === true
  );
}

function isTerminalPod(pod: V1Pod): boolean {
  return pod.status?.phase === "Failed" || pod.status?.phase === "Succeeded";
}

/** Why a pod is not up yet, such as an image that cannot be pulled or no node with room for it. */
function podWaitingReason(pod: V1Pod): string | undefined {
  const waiting = pod.status?.containerStatuses?.find((entry) => entry.name === CONTAINER_NAME)
    ?.state?.waiting;
  const unscheduled = pod.status?.conditions?.find(
    (condition) => condition.type === "PodScheduled" && condition.status === "False",
  );
  const source = waiting ?? unscheduled;
  return [source?.reason, source?.message].filter(Boolean).join(": ") || undefined;
}

function exitCode(status: V1Status): number {
  if (status.status === "Success") return 0;
  const cause = status.details?.causes?.find((entry) => entry.reason === "ExitCode");
  const code = Number(cause?.message);
  return Number.isSafeInteger(code) && code >= 0 && code <= 255 ? code : 1;
}

function isApiStatus(error: unknown, code: number): boolean {
  // ApiException carries the HTTP status as `code`.
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

/** The API server's answer to this request, which asking again would only repeat. */
function isApiRefusal(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const { code } = error;
  return typeof code === "number" && code >= 400 && code < 500 && code !== 408 && code !== 429;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && (value ?? 0) > 0 ? value! : fallback;
}

const QUANTITY_UNITS = ["", "k", "M", "G", "T", "P", "E"];

/** A Kubernetes storage quantity such as `8Gi`, `1.5Gi`, `500M` or `1e9` in bytes. */
function quantityBytes(quantity: string): bigint | undefined {
  if (/^\d+(?:\.\d+)?[eE][+-]?\d+$/.test(quantity)) return BigInt(Math.floor(Number(quantity)));
  const [, amount, unit, binary] = /^(\d+(?:\.\d+)?)([kKMGTPE]?)(i?)$/.exec(quantity) ?? [];
  if (amount === undefined || unit === undefined) return undefined;
  const power = QUANTITY_UNITS.indexOf(unit === "K" ? "k" : unit);
  return BigInt(Math.floor(Number(amount) * (binary ? 1024 : 1000) ** power));
}

/** Bound setup as well as transport, including authentication before the HTTP request starts. */
function abortableRequest<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error("Kubernetes request aborted"));
    signal.addEventListener("abort", abort, { once: true });
    request.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

async function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, ms);
    const abort = () => done(signal.reason ?? new Error("Kubernetes operation aborted"));
    function done(error?: unknown) {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    }
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
