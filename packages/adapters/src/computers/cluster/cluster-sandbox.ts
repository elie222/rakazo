import type {
  AdapterContext,
  CommandRequest,
  ComputerActionRequest,
  ComputerInput,
  ComputerRef,
  ControlLeaseRef,
  PortableFile,
  ProcessEvent,
  SandboxDestroyOptions,
  SandboxProvider,
  ScreenRequest,
  TerminalRequest,
  WorkspaceDirectoryRequest,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { SandboxUnavailableError } from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { cancelComputerRunWork, probeBackgroundWork } from "../computer-idle.js";
import { manageComputerWorkspaceDirectories } from "../computer-workspace.js";
import type { SandboxHostClients } from "./sandbox-hosts.js";

export const CLUSTER_KIND = "cluster";

interface ClusterLifecycleHooks {
  started(homeKey: string, ref: ComputerRef): Promise<void>;
  stopped(homeKey: string, action: "stopped" | "destroyed"): Promise<void>;
}

/**
 * Sends each computer pinned to a sandbox host (kind "cluster") to that host's supervisor, and
 * every other computer to the deployment's own sandbox. A provision request names only the home
 * key, so the pin is looked up by it.
 */
export class ClusterSandbox implements SandboxProvider {
  readonly pageBrowser?: SandboxProvider["pageBrowser"];
  readonly configureBrowserEgress: NonNullable<SandboxProvider["configureBrowserEgress"]>;

  constructor(
    readonly inner: SandboxProvider,
    private readonly prisma: PrismaClient,
    readonly hosts: SandboxHostClients,
    private readonly hooks: ClusterLifecycleHooks,
  ) {
    // Bots are offered page tools only where the deployment's own computers have them.
    if (inner.pageBrowser)
      this.pageBrowser = async (computer, request, context) => {
        const provider = await this.route(computer);
        return provider.pageBrowser
          ? provider.pageBrowser(computer, request, context)
          : {
              ok: false,
              uncertain: false,
              fallback: "computer_act",
              error: "Page browser is unavailable on this computer.",
            };
      };
    this.configureBrowserEgress = async (computer, route, context) =>
      (await (await this.route(computer)).configureBrowserEgress?.(computer, route, context)) ??
      false;
  }

  private async placement(homeKey: string) {
    const computer = await runAsSystem("route a computer to its sandbox host", () =>
      this.prisma.computer.findUnique({ where: { homeKey }, select: { host: true } }),
    );
    return computer?.host ?? undefined;
  }

  private async hostProvider(homeKey: string): Promise<SandboxProvider> {
    const host = await this.placement(homeKey);
    if (!host) throw new Error("This computer is not placed on a sandbox host.");
    if (host.status === "unavailable")
      throw new SandboxUnavailableError({ cause: new Error(`sandbox host ${host.name} is down`) });
    return this.hosts.forHost(host);
  }

  private async route(computer: Pick<ComputerRef, "kind" | "botId">): Promise<SandboxProvider> {
    return computer.kind === CLUSTER_KIND ? this.hostProvider(computer.botId) : this.inner;
  }

  ownsReference(computer: Pick<ComputerRef, "kind" | "providerRef">) {
    return computer.kind === CLUSTER_KIND || (this.inner.ownsReference?.(computer) ?? true);
  }

  billsWhileRunning(computer: Pick<ComputerRef, "kind">) {
    return computer.kind !== CLUSTER_KIND && (this.inner.billsWhileRunning?.(computer) ?? false);
  }

  async keepsHome(computer: ComputerRef) {
    if (computer.kind === CLUSTER_KIND) return true;
    return (await this.inner.keepsHome?.(computer)) ?? false;
  }

  describe() {
    return this.inner.describe();
  }

  async provisionKind(homeKey?: string) {
    if (homeKey && (await this.placement(homeKey))) return CLUSTER_KIND;
    return (await this.inner.provisionKind?.(homeKey)) ?? this.inner.describe().id;
  }

  async ownConnection(homeKey: string) {
    if (await this.placement(homeKey)) return false;
    return (await this.inner.ownConnection?.(homeKey)) ?? false;
  }

  async provision(request: Parameters<SandboxProvider["provision"]>[0], context: AdapterContext) {
    const host = await this.placement(request.botId);
    if (!host) return this.inner.provision(request, context);
    const provider = await this.hostProvider(request.botId);
    // Asked now, not from the last health check: a computer never starts on a host that has
    // stopped governing egress since.
    const { error } = await this.hosts.check(host);
    if (error)
      throw new SandboxUnavailableError({
        cause: new Error(`sandbox host ${host.name}: ${error}`),
      });
    const ref = await provider.provision(
      {
        ...request,
        providerRef: request.providerKind === CLUSTER_KIND ? request.providerRef : undefined,
      },
      context,
    );
    // The host started it with no egress; its grants follow before anyone uses it.
    // The machine is up: a failed audit write must not report a boot with nothing to roll back.
    await bestEffort("record a started computer", this.hooks.started(request.botId, ref));
    return ref;
  }

  async isRunning(computer: ComputerRef, context: AdapterContext) {
    const provider = await this.route(computer);
    return (await provider.isRunning?.(computer, context)) ?? false;
  }

  async isStopped(computer: ComputerRef, context: AdapterContext) {
    const provider = await this.route(computer);
    return (await provider.isStopped?.(computer, context)) ?? false;
  }

  async hasMountedHome(computer: ComputerRef, context: AdapterContext) {
    if (computer.kind === CLUSTER_KIND) return false;
    return (await this.inner.hasMountedHome?.(computer, context)) ?? false;
  }

  async workspaceDirectories(
    computer: ComputerRef,
    request: WorkspaceDirectoryRequest,
    context: AdapterContext,
  ) {
    return manageComputerWorkspaceDirectories(
      await this.route(computer),
      computer,
      request,
      context,
    );
  }

  async environment(computer: ComputerRef, context: AdapterContext) {
    return (await this.route(computer)).environment?.(computer, context);
  }

  async prepare(computer: ComputerRef, context: AdapterContext) {
    return (await this.route(computer)).prepare(computer, context);
  }

  async *execute(
    computer: ComputerRef,
    request: CommandRequest,
    context: AdapterContext,
  ): AsyncIterable<ProcessEvent> {
    yield* (await this.route(computer)).execute(computer, request, context);
  }

  async cancelRunWork(
    computer: ComputerRef,
    computerId: string,
    runId: string,
    context: AdapterContext,
  ) {
    // The same fallbacks as the deployment's own computers: a host's Docker provider has no
    // native hooks, so the Linux marker probe and command cleanup do the work.
    return cancelComputerRunWork(await this.route(computer), computer, computerId, runId, context);
  }

  async inspectBackgroundWork(computer: ComputerRef, markerId: string, context: AdapterContext) {
    const provider = await this.route(computer);
    return provider.inspectBackgroundWork
      ? provider.inspectBackgroundWork(computer, markerId, context)
      : probeBackgroundWork(provider, computer, markerId, context);
  }

  async connectScreen(computer: ComputerRef, request: ScreenRequest, context: AdapterContext) {
    return (await this.route(computer)).connectScreen(computer, request, context);
  }

  async connectTerminal(computer: ComputerRef, request: TerminalRequest, context: AdapterContext) {
    const provider = await this.route(computer);
    if (!provider.connectTerminal)
      throw new ClientError("BAD_REQUEST", "This computer has no terminal.");
    return provider.connectTerminal(computer, request, context);
  }

  async setScreenControl(
    computer: ComputerRef,
    interactive: boolean,
    context: AdapterContext,
    controlToken?: string,
  ) {
    await (await this.route(computer)).setScreenControl?.(
      computer,
      interactive,
      context,
      controlToken,
    );
  }

  async sendInput(
    computer: ComputerRef,
    input: ComputerInput,
    lease: ControlLeaseRef,
    context: AdapterContext,
  ) {
    return (await this.route(computer)).sendInput(computer, input, lease, context);
  }

  async observe(computer: ComputerRef, context: AdapterContext) {
    return (await this.route(computer)).observe(computer, context);
  }

  async act(computer: ComputerRef, request: ComputerActionRequest, context: AdapterContext) {
    return (await this.route(computer)).act(computer, request, context);
  }

  async listFiles(computer: ComputerRef, path: string, context: AdapterContext) {
    return (await this.route(computer)).listFiles(computer, path, context);
  }

  async listStoppedFiles(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
    options?: { savedAt?: Date },
  ) {
    return (await this.route(computer)).listStoppedFiles?.(computer, path, context, options);
  }

  async readFile(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
    options?: { maxBytes?: number },
  ) {
    return (await this.route(computer)).readFile(computer, path, context, options);
  }

  async readStoppedFile(
    computer: ComputerRef,
    path: string,
    context: AdapterContext,
    options: { maxBytes: number; savedAt?: Date },
  ) {
    return (await this.route(computer)).readStoppedFile?.(computer, path, context, options);
  }

  async writeFile(computer: ComputerRef, file: PortableFile, context: AdapterContext) {
    return (await this.route(computer)).writeFile(computer, file, context);
  }

  async *exportWorkspace(
    computer: ComputerRef,
    context: AdapterContext,
    limits?: WorkspaceExportLimits,
  ) {
    yield* (await this.route(computer)).exportWorkspace(computer, context, limits);
  }

  async importWorkspace(
    computer: ComputerRef,
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ) {
    return (await this.route(computer)).importWorkspace(computer, files, context);
  }

  async snapshot(computer: ComputerRef, context: AdapterContext) {
    return (await this.route(computer)).snapshot(computer, context);
  }

  async keepAlive(computer: ComputerRef) {
    await (await this.route(computer)).keepAlive?.(computer);
  }

  async releaseScreen(computer: ComputerRef, context: AdapterContext) {
    await (await this.route(computer)).releaseScreen?.(computer, context);
  }

  async stop(
    computer: ComputerRef,
    context: AdapterContext,
    options?: { discardUnsaved?: boolean },
  ) {
    await (await this.route(computer)).stop(computer, context, options);
    if (computer.kind === CLUSTER_KIND)
      await bestEffort("record a stopped computer", this.hooks.stopped(computer.botId, "stopped"));
  }

  async assertDestroyConnection(computer: ComputerRef, signal: AbortSignal) {
    await (await this.route(computer)).assertDestroyConnection?.(computer, signal);
  }

  async destroy(computer: ComputerRef, context: AdapterContext, options?: SandboxDestroyOptions) {
    await (await this.route(computer)).destroy(computer, context, options);
    if (computer.kind === CLUSTER_KIND)
      await bestEffort(
        "record a deleted computer",
        this.hooks.stopped(computer.botId, "destroyed"),
      );
  }

  get deleteMachine() {
    return this.inner.deleteMachine?.bind(this.inner);
  }
}
