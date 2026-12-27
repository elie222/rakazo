import type {
  AdapterContext,
  MessagingInboundEvent,
  MessagingPlatformDescriptor,
  MessagingSendRequest,
  MessagingSurface,
} from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import {
  ChatSdkMessagingSurface,
  MessagingSendError,
  messagingAddresses,
  providerOfThreadId,
} from "./chat-sdk-surface.js";
import type {
  DeploymentMessagingSettings,
  LoadedDeploymentMessaging,
} from "./deployment-messaging-settings.js";
import type { MessagingMountContext } from "./messaging-platform-descriptor.js";

type CachedProviderSurface = {
  ciphertext: string;
  digest: string;
  descriptor: MessagingPlatformDescriptor;
  surface: ChatSdkMessagingSurface;
};

/**
 * Messaging surface that composes static env-configured platforms with deployment-owned
 * encrypted connections from `IntegrationProviderConfig`. Connections can be paused, re-enabled
 * or rotated across API and worker without restarting either process.
 */
export class DeploymentMessagingSurface implements MessagingSurface {
  private readonly cached = new Map<string, CachedProviderSurface>();
  private readonly paused = new Map<string, MessagingPlatformDescriptor>();
  private sink: ((event: MessagingInboundEvent) => Promise<void>) | undefined;
  private initialized = false;
  private stopping = false;

  constructor(
    private readonly settings: DeploymentMessagingSettings,
    private readonly context: MessagingMountContext = {},
    private readonly fallback?: MessagingSurface,
  ) {}

  describe() {
    return {
      id: "deployment-messaging",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { providers: this.platforms().map((platform) => platform.provider) },
    };
  }

  platforms(): MessagingPlatformDescriptor[] {
    const overridden = new Set([...this.cached.keys(), ...this.paused.keys()]);
    return [
      ...(this.fallback?.platforms().filter((platform) => !overridden.has(platform.provider)) ??
        []),
      ...[...this.cached.values()].map((entry) => entry.descriptor),
    ];
  }

  async resolvePlatforms(): Promise<MessagingPlatformDescriptor[]> {
    const loaded = await this.settings.loadAll();
    const retired: ChatSdkMessagingSurface[] = [];
    for (const [provider, entry] of loaded) {
      const result = this.reconcileProvider(provider, entry);
      if (result.retired) retired.push(result.retired);
      if (result.mounted && this.initialized && !this.stopping) {
        await bestEffort("initialize deployment messaging surface", result.mounted.initialize());
      }
    }
    await Promise.all(
      retired.map((surface) =>
        bestEffort("shut down replaced messaging surface", surface.shutdown()),
      ),
    );
    const overridden = new Set([...this.cached.keys(), ...this.paused.keys()]);
    const fallbackPlatforms =
      (await this.fallback?.resolvePlatforms?.()) ?? this.fallback?.platforms() ?? [];
    return [
      ...fallbackPlatforms.filter((platform) => !overridden.has(platform.provider)),
      ...[...this.cached.values()].map((entry) => entry.descriptor),
    ];
  }

  async describePlatform(provider: string): Promise<MessagingPlatformDescriptor | undefined> {
    if (this.settings.has(provider)) {
      const resolved = await this.resolveProviderSurface(provider);
      if (resolved.kind === "managed") return this.cached.get(provider)?.descriptor;
      if (resolved.kind === "paused") return this.paused.get(provider);
    }
    if (this.fallback?.describePlatform) return await this.fallback.describePlatform(provider);
    const base = (await this.fallback?.resolvePlatforms?.()) ?? this.fallback?.platforms() ?? [];
    return base.find((platform) => platform.provider === provider);
  }

  async resolveAddresses(signal?: AbortSignal): Promise<Record<string, string>> {
    await this.resolvePlatforms();
    const overridden = new Set([...this.cached.keys(), ...this.paused.keys()]);
    const fallbackAddresses =
      (await this.fallback?.resolveAddresses?.(signal)) ??
      messagingAddresses(this.fallback?.platforms() ?? []);
    const merged: Record<string, string> = {};
    for (const [provider, address] of Object.entries(fallbackAddresses)) {
      if (!overridden.has(provider)) merged[provider] = address;
    }
    const managed = await Promise.all(
      [...this.cached.values()].map((entry) => entry.surface.resolveAddresses(signal)),
    );
    for (const map of managed) Object.assign(merged, map);
    return merged;
  }

  onInbound(sink: (event: MessagingInboundEvent) => Promise<void>): void {
    this.sink = sink;
    this.fallback?.onInbound(async (event) => {
      if (this.settings.has(event.provider)) {
        const resolved = await this.resolveProviderSurface(event.provider);
        if (resolved.kind !== "fallback") return;
      }
      await sink(event);
    });
    for (const entry of this.cached.values()) entry.surface.onInbound(sink);
  }

  async initialize(): Promise<void> {
    this.initialized = true;
    await this.resolvePlatforms();
    await Promise.all(
      [...this.cached.values()].map((entry) =>
        bestEffort("initialize deployment messaging surface", entry.surface.initialize()),
      ),
    );
    await this.fallback?.initialize?.();
  }

  async stopReceiving(): Promise<void> {
    this.stopping = true;
    await this.fallback?.stopReceiving?.();
    await Promise.all(
      [...this.cached.values()].map((entry) =>
        bestEffort("stop receiving on deployment messaging surface", entry.surface.stopReceiving()),
      ),
    );
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    const surfaces = [...this.cached.values()].map((entry) => entry.surface);
    this.cached.clear();
    this.paused.clear();
    await Promise.all(
      surfaces.map((surface) =>
        bestEffort("shut down deployment messaging surface", surface.shutdown()),
      ),
    );
    await this.fallback?.shutdown?.();
  }

  handleWebhook(provider: string, request: Request): Promise<Response> | null {
    if (!this.settings.has(provider)) {
      return this.fallback?.handleWebhook(provider, request) ?? null;
    }
    return this.dispatchManagedWebhook(provider, request);
  }

  handleInstallationWebhook(
    provider: string,
    installationId: string,
    request: Request,
  ): Promise<Response> | null {
    return this.fallback?.handleInstallationWebhook?.(provider, installationId, request) ?? null;
  }

  async sendToThread(request: MessagingSendRequest, context: AdapterContext) {
    const provider = providerOfThreadId(request.threadId);
    const resolved = await this.resolveProviderSurface(provider);
    if (resolved.kind === "paused") {
      throw new MessagingSendError(new Error(`Messaging provider ${provider} is paused`), {
        permanent: false,
        retryAfterMs: null,
        paused: true,
      });
    }
    if (resolved.kind === "managed") return resolved.surface.sendToThread(request, context);
    if (!this.fallback)
      throw new Error(`No messaging provider mounted for thread ${request.threadId}`);
    return this.fallback.sendToThread(request, context);
  }

  async openDirectThread(provider: string, address: string, context: AdapterContext) {
    const resolved = await this.resolveProviderSurface(provider);
    if (resolved.kind === "paused") {
      throw new MessagingSendError(new Error(`Messaging provider ${provider} is paused`), {
        permanent: false,
        retryAfterMs: null,
        paused: true,
      });
    }
    if (resolved.kind === "managed") {
      return resolved.surface.openDirectThread(provider, address, context);
    }
    if (!this.fallback) throw new Error(`Unknown messaging provider: ${provider}`);
    return this.fallback.openDirectThread(provider, address, context);
  }

  async acknowledge(threadId: string, handle: string, context: AdapterContext) {
    const provider = providerOfThreadId(threadId);
    const resolved = await this.resolveProviderSurface(provider);
    if (resolved.kind === "paused") return;
    if (resolved.kind === "managed") return resolved.surface.acknowledge(threadId, handle, context);
    await this.fallback?.acknowledge(threadId, handle, context);
  }

  async completeReceipt(threadId: string, handle: string, context: AdapterContext) {
    const provider = providerOfThreadId(threadId);
    const resolved = await this.resolveProviderSurface(provider);
    if (resolved.kind === "paused") return;
    if (resolved.kind === "managed") {
      await resolved.surface.completeReceipt?.(threadId, handle, context);
      return;
    }
    await this.fallback?.completeReceipt?.(threadId, handle, context);
  }

  async fetchThreadHistory(
    threadId: string,
    options: { before: string; limit: number },
    context: AdapterContext,
  ) {
    const provider = providerOfThreadId(threadId);
    const resolved = await this.resolveProviderSurface(provider);
    if (resolved.kind === "paused") return [];
    if (resolved.kind === "managed") {
      return resolved.surface.fetchThreadHistory(threadId, options, context);
    }
    return (await this.fallback?.fetchThreadHistory?.(threadId, options, context)) ?? [];
  }

  async canSendDirect(
    provider: string,
    target: { address: string; lastInboundAt: Date | null },
  ): Promise<boolean> {
    const resolved = await this.resolveProviderSurface(provider);
    if (resolved.kind === "paused") return true;
    if (resolved.kind === "managed") return resolved.surface.canSendDirect(provider, target);
    return (await this.fallback?.canSendDirect?.(provider, target)) ?? true;
  }

  private async dispatchManagedWebhook(provider: string, request: Request): Promise<Response> {
    const resolved = await this.resolveProviderSurface(provider);
    if (resolved.kind === "paused") {
      return Response.json({ error: "Messaging provider paused" }, { status: 404 });
    }
    if (resolved.kind === "managed") {
      return (
        (await resolved.surface.handleWebhook(provider, request)) ??
        Response.json({ error: "Unknown provider" }, { status: 404 })
      );
    }
    const fallbackResponse = await this.fallback?.handleWebhook(provider, request);
    return fallbackResponse ?? Response.json({ error: "Unknown provider" }, { status: 404 });
  }

  private async resolveProviderSurface(
    provider: string,
  ): Promise<
    | { kind: "managed"; surface: ChatSdkMessagingSurface }
    | { kind: "paused" }
    | { kind: "fallback" }
  > {
    if (!this.settings.has(provider)) return { kind: "fallback" };
    const loaded = await this.settings.load(provider);
    const { retired, mounted } = this.reconcileProvider(provider, loaded);
    if (retired) {
      await bestEffort("shut down replaced messaging surface", retired.shutdown());
    }
    if (mounted && this.initialized && !this.stopping) {
      await bestEffort("initialize deployment messaging surface", mounted.initialize());
    }
    if (loaded.state === "paused") return { kind: "paused" };
    if (loaded.state === "absent") return { kind: "fallback" };
    const entry = this.cached.get(provider);
    return entry ? { kind: "managed", surface: entry.surface } : { kind: "fallback" };
  }

  private reconcileProvider(
    provider: string,
    loaded: LoadedDeploymentMessaging,
  ): { retired?: ChatSdkMessagingSurface; mounted?: ChatSdkMessagingSurface } {
    const existing = this.cached.get(provider);
    if (loaded.state === "absent") {
      this.paused.delete(provider);
      this.cached.delete(provider);
      return existing ? { retired: existing.surface } : {};
    }
    if (loaded.state === "paused") {
      const descriptor = existing?.descriptor ?? this.descriptorFromCodec(provider, loaded.config);
      if (descriptor) this.paused.set(provider, descriptor);
      this.cached.delete(provider);
      return existing ? { retired: existing.surface } : {};
    }
    this.paused.delete(provider);
    if (
      existing &&
      existing.ciphertext === loaded.ciphertext &&
      existing.digest === loaded.digest
    ) {
      return {};
    }
    const codec = this.settings.codec(provider);
    if (!codec) return {};
    const platform = codec.mount(loaded.config, this.context);
    const surface = new ChatSdkMessagingSurface([platform]);
    if (this.sink) surface.onInbound(this.sink);
    const [descriptor] = surface.platforms();
    this.cached.set(provider, {
      ciphertext: loaded.ciphertext,
      digest: loaded.digest,
      descriptor: descriptor!,
      surface,
    });
    return { ...(existing ? { retired: existing.surface } : {}), mounted: surface };
  }

  private descriptorFromCodec(
    provider: string,
    config: Parameters<NonNullable<ReturnType<DeploymentMessagingSettings["codec"]>>["mount"]>[0],
  ): MessagingPlatformDescriptor | undefined {
    const codec = this.settings.codec(provider);
    if (!codec) return undefined;
    const platform = codec.mount(config, this.context);
    return {
      provider: platform.provider,
      capabilities: platform.capabilities,
      ...(platform.outbound ? { outbound: platform.outbound } : {}),
      address: platform.address,
    };
  }
}
