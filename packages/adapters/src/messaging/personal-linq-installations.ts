import { randomBytes } from "node:crypto";
import type {
  AdapterContext,
  MessagingInboundEvent,
  MessagingInboundMessage,
  MessagingPlatformDescriptor,
  MessagingSendRequest,
  MessagingSendResult,
  MessagingSurface,
  SecretStore,
} from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, runAsSystem } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { ZodError } from "zod";
import { linqOutbound } from "../providers/messaging/linq/linq-helpers.js";
import { linqDeploymentCodec } from "../providers/messaging/linq/linq-messaging.js";
import {
  linqWhatsappDeploymentCodec,
  linqWhatsappOutbound,
} from "../providers/messaging/linq-whatsapp/linq-whatsapp-messaging.js";
import { credentialDigest } from "../secrets/credential-digest.js";
import type { SecretCleanup, SecretCleanupDeps } from "../secrets/secret-cleanup.js";
import {
  cleanUpUnsavedSecret,
  finishSecretCleanup,
  recordSecretCleanup,
  savedSecretIn,
} from "../secrets/secret-cleanup.js";
import { ChatSdkMessagingSurface } from "./chat-sdk-surface.js";
import type { MessagingMountContext } from "./messaging-platform-descriptor.js";

export const PERSONAL_LINQ_PROVIDERS = ["linq", "linq-whatsapp"] as const;
export type PersonalLinqProvider = (typeof PERSONAL_LINQ_PROVIDERS)[number];

const INSTALLATION_ID_RE = /^[0-9a-f]{32}$/;
const MAX_CACHED_SURFACES = 128;

function isPersonalLinqProvider(provider: string): provider is PersonalLinqProvider {
  return provider === "linq" || provider === "linq-whatsapp";
}

function personalLinqWebhookUrl(
  inboundOrigin: string | undefined,
  provider: PersonalLinqProvider,
  installationId: string,
): string {
  const path = `/api/v1/messaging/webhook/${provider}/${installationId}`;
  if (!inboundOrigin) return path;
  return new URL(path, inboundOrigin).toString();
}

interface PersonalLinqSummary {
  id: string;
  provider: PersonalLinqProvider;
  phoneNumber: string;
  botId: string;
  botName?: string | undefined;
  webhookUrl: string;
  allowedMarkets?: string[] | undefined;
}

interface PersonalLinqSaveInput {
  id?: string | undefined;
  provider: PersonalLinqProvider;
  botId: string;
  apiKey: string;
  signingSecret: string;
  phoneNumber: string;
  allowedMarkets?: string | string[] | undefined;
  baseUrl?: string | undefined;
}

type LoadedPersonalLinq = {
  id: string;
  provider: PersonalLinqProvider;
  spaceId: string;
  userId: string;
  botId: string;
  phoneNumber: string;
  digest: string;
  config:
    | ReturnType<typeof linqDeploymentCodec.parse>
    | ReturnType<typeof linqWhatsappDeploymentCodec.parse>;
};

function parsePersonalLinqConfig(input: {
  provider: PersonalLinqProvider;
  apiKey: string;
  signingSecret: string;
  phoneNumber: string;
  allowedMarkets?: string | string[] | undefined;
  baseUrl?: string | undefined;
}) {
  try {
    if (input.provider === "linq") {
      return linqDeploymentCodec.parse({
        provider: "linq",
        enabled: true,
        apiKey: input.apiKey,
        signingSecret: input.signingSecret,
        phoneNumber: input.phoneNumber,
        ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
      });
    }
    return linqWhatsappDeploymentCodec.parse({
      provider: "linq-whatsapp",
      enabled: true,
      apiKey: input.apiKey,
      signingSecret: input.signingSecret,
      phoneNumber: input.phoneNumber,
      allowedMarkets: input.allowedMarkets ?? ["EEA", "BR", "TR"],
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    });
  } catch (error) {
    if (error instanceof ZodError) {
      const issue = error.issues[0]?.message ?? "Invalid Linq configuration";
      throw new ClientError("BAD_REQUEST", issue);
    }
    throw error;
  }
}

function personalLinqCredential(id: string, ref: string): SecretCleanup {
  return { kind: "messaging_installation", recordId: id, ref };
}

/**
 * Per-user BYO Linq connections (`linq` for iMessage/SMS/RCS and `linq-whatsapp` for WhatsApp),
 * stored encrypted in `messaging_installations` with no deployment-wide Linq credentials required.
 */
export class PersonalLinqInstallations {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: SecretStore,
    private readonly cleanupJobs: SecretCleanupDeps["jobs"],
    private readonly inboundOrigin?: string,
  ) {}

  private get cleanup(): SecretCleanupDeps {
    return { prisma: this.prisma, secrets: this.secrets, jobs: this.cleanupJobs };
  }

  prepare(provider: PersonalLinqProvider): { id: string; webhookUrl: string } {
    const id = randomBytes(16).toString("hex");
    return { id, webhookUrl: personalLinqWebhookUrl(this.inboundOrigin, provider, id) };
  }

  async list(actor: Actor): Promise<PersonalLinqSummary[]> {
    const rows = await runAsSystem("list personal Linq installations", () =>
      this.prisma.messagingInstallation.findMany({
        where: {
          userId: actor.userId,
          provider: { in: [...PERSONAL_LINQ_PROVIDERS] },
          space: { pausedAt: null, deletingAt: null },
        },
        include: { bot: { select: { name: true } } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
    );
    return Promise.all(
      rows.map(async (row) => {
        const provider = row.provider as PersonalLinqProvider;
        let allowedMarkets: string[] | undefined;
        if (provider === "linq-whatsapp") {
          const loaded = await this.load(provider, row.id);
          if (loaded && "allowedMarkets" in loaded.config) {
            allowedMarkets = loaded.config.allowedMarkets;
          }
        }
        return {
          id: row.id,
          provider,
          phoneNumber: row.workspaceName,
          botId: row.botId,
          ...(row.bot?.name ? { botName: row.bot.name } : {}),
          webhookUrl: personalLinqWebhookUrl(this.inboundOrigin, provider, row.id),
          ...(allowedMarkets ? { allowedMarkets } : {}),
        };
      }),
    );
  }

  async save(actor: Actor, input: PersonalLinqSaveInput): Promise<PersonalLinqSummary> {
    const config = parsePersonalLinqConfig(input);
    const bot = await runAsSystem("resolve personal Linq bot", () =>
      this.prisma.bot.findFirst({
        where: {
          id: input.botId,
          userId: actor.userId,
          archivedAt: null,
          space: {
            pausedAt: null,
            deletingAt: null,
            memberships: { some: { userId: actor.userId } },
          },
        },
        select: { id: true, name: true, spaceId: true },
      }),
    );
    if (!bot) throw new IsolationError("Bot not found");

    if (input.id && !INSTALLATION_ID_RE.test(input.id)) {
      throw new ClientError("BAD_REQUEST", "Invalid installation id");
    }
    const id = input.id ?? randomBytes(16).toString("hex");
    const existing = await runAsSystem("check existing personal Linq installation", () =>
      this.prisma.messagingInstallation.findUnique({
        where: { id },
        select: {
          id: true,
          userId: true,
          provider: true,
          botId: true,
          spaceId: true,
          ciphertext: true,
        },
      }),
    );
    if (existing && (existing.userId !== actor.userId || existing.provider !== input.provider)) {
      throw new ClientError("BAD_REQUEST", "Linq connection cannot be updated");
    }

    const sealed = await this.secrets.put(
      JSON.stringify(config),
      {
        operationId: id,
        traceId: id,
        spaceId: bot.spaceId,
        userId: actor.userId,
        signal: AbortSignal.timeout(10_000),
      },
      { recordId: id },
    );

    const replaced =
      existing && existing.ciphertext !== sealed.ciphertext
        ? personalLinqCredential(id, existing.ciphertext)
        : undefined;
    try {
      await runAsSystem("save personal Linq installation", async () => {
        await this.prisma.$transaction(async (tx) => {
          if (existing) {
            await tx.messagingInstallation.update({
              where: { id },
              data: {
                workspaceName: config.phoneNumber,
                spaceId: bot.spaceId,
                botId: bot.id,
                ciphertext: sealed.ciphertext,
              },
            });
            if (existing.botId !== bot.id || existing.spaceId !== bot.spaceId) {
              await tx.messagingIdentity.updateMany({
                where: { installationId: id, userId: actor.userId },
                data: { botId: bot.id, spaceId: bot.spaceId },
              });
            }
            await savedSecretIn(this.cleanup, tx, sealed.ciphertext);
            if (replaced) await recordSecretCleanup(this.cleanup, tx, replaced);
          } else {
            await tx.messagingInstallation.create({
              data: {
                id,
                provider: input.provider,
                workspaceId: id,
                workspaceName: config.phoneNumber,
                spaceId: bot.spaceId,
                userId: actor.userId,
                botId: bot.id,
                ciphertext: sealed.ciphertext,
              },
            });
            await savedSecretIn(this.cleanup, tx, sealed.ciphertext);
          }
        });
      });
    } catch (error) {
      await cleanUpUnsavedSecret(this.cleanup, personalLinqCredential(id, sealed.ciphertext));
      throw error;
    }

    if (replaced) {
      await finishSecretCleanup(this.cleanup, replaced);
    }

    return {
      id,
      provider: input.provider,
      phoneNumber: config.phoneNumber,
      botId: bot.id,
      botName: bot.name,
      webhookUrl: personalLinqWebhookUrl(this.inboundOrigin, input.provider, id),
      ...("allowedMarkets" in config ? { allowedMarkets: config.allowedMarkets } : {}),
    };
  }

  async remove(actor: Actor, id: string): Promise<boolean> {
    let cleanup: SecretCleanup | null = null;
    const removed = await runAsSystem("remove personal Linq installation", async () => {
      const existing = await this.prisma.messagingInstallation.findFirst({
        where: {
          id,
          userId: actor.userId,
          provider: { in: [...PERSONAL_LINQ_PROVIDERS] },
        },
        select: { id: true, spaceId: true, ciphertext: true },
      });
      if (!existing) return false;
      cleanup = personalLinqCredential(existing.id, existing.ciphertext);
      await this.prisma.$transaction(async (tx) => {
        await tx.messagingIdentity.deleteMany({ where: { installationId: existing.id } });
        await tx.messagingInstallation.delete({ where: { id: existing.id } });
        await recordSecretCleanup(this.cleanup, tx, cleanup!);
      });
      return true;
    });

    if (cleanup) {
      await finishSecretCleanup(this.cleanup, cleanup);
    }
    return removed;
  }

  async load(provider: PersonalLinqProvider, id: string): Promise<LoadedPersonalLinq | null> {
    const row = await runAsSystem("load personal Linq installation", () =>
      this.prisma.messagingInstallation.findUnique({
        where: { provider_workspaceId: { provider, workspaceId: id } },
        select: {
          id: true,
          provider: true,
          spaceId: true,
          userId: true,
          botId: true,
          workspaceName: true,
          ciphertext: true,
          space: { select: { pausedAt: true, deletingAt: true } },
        },
      }),
    );
    if (!row || row.space.pausedAt || row.space.deletingAt) return null;
    try {
      const plaintext = await this.secrets.load(row.ciphertext, row.id);
      const raw = JSON.parse(plaintext) as unknown;
      const config =
        provider === "linq"
          ? linqDeploymentCodec.parse(raw)
          : linqWhatsappDeploymentCodec.parse(raw);
      return {
        id: row.id,
        provider,
        spaceId: row.spaceId,
        userId: row.userId,
        botId: row.botId,
        phoneNumber: row.workspaceName,
        digest: credentialDigest(plaintext),
        config,
      };
    } catch (error) {
      getLogger().warn("personal Linq installation unreadable", {
        provider,
        installationId: row.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }
}

type CachedPersonalSurface = {
  loaded: LoadedPersonalLinq;
  surface: ChatSdkMessagingSurface;
};

/**
 * Messaging surface that routes per-user BYO Linq webhooks and outbound sends
 * (`linq~<id>:...` and `linq-whatsapp~<id>:...`) to each user's isolated Linq credentials,
 * delegating all deployment-wide traffic to `fallback`.
 */
export class PersonalLinqMessagingSurface implements MessagingSurface {
  private readonly cached = new Map<string, CachedPersonalSurface>();
  private sink: ((event: MessagingInboundEvent) => Promise<void>) | undefined;

  constructor(
    private readonly store: PersonalLinqInstallations,
    private readonly context: MessagingMountContext = {},
    private readonly fallback?: MessagingSurface,
  ) {}

  describe() {
    return {
      id: "personal-linq-messaging",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: { providers: this.platforms().map((platform) => platform.provider) },
    };
  }

  platforms(): MessagingPlatformDescriptor[] {
    return this.fallback?.platforms() ?? [];
  }

  async resolvePlatforms(): Promise<MessagingPlatformDescriptor[]> {
    return (await this.fallback?.resolvePlatforms?.()) ?? this.fallback?.platforms() ?? [];
  }

  async describePlatform(provider: string): Promise<MessagingPlatformDescriptor | undefined> {
    const fromFallback = this.fallback?.describePlatform
      ? await this.fallback.describePlatform(provider)
      : ((await this.fallback?.resolvePlatforms?.()) ?? this.fallback?.platforms() ?? []).find(
          (platform) => platform.provider === provider,
        );
    if (fromFallback) return fromFallback;
    if (provider === "linq") {
      return {
        provider: "linq",
        outbound: linqOutbound,
        capabilities: { direct: true, groups: false, receipt: null, files: true },
      };
    }
    if (provider === "linq-whatsapp") {
      return {
        provider: "linq-whatsapp",
        outbound: linqWhatsappOutbound,
        capabilities: { direct: true, groups: false, receipt: null, files: false, replyOnly: true },
      };
    }
    return undefined;
  }

  resolveAddresses(signal?: AbortSignal): Promise<Record<string, string>> {
    return this.fallback?.resolveAddresses?.(signal) ?? Promise.resolve({});
  }

  async canSendDirect(
    provider: string,
    target: { address: string; lastInboundAt: Date | null },
  ): Promise<boolean> {
    if (isPersonalLinqProvider(provider)) {
      const scoped = parseScopedAddress(target.address);
      if (scoped) {
        const loaded = await this.store.load(provider, scoped.installationId);
        if (!loaded) return false;
        const entry = await this.mount(loaded);
        return (
          entry.surface.canSendDirect?.(provider, {
            ...target,
            address: scoped.rawAddress,
          }) ?? true
        );
      }
    }
    return (await this.fallback?.canSendDirect?.(provider, target)) ?? true;
  }

  onInbound(sink: (event: MessagingInboundEvent) => Promise<void>): void {
    this.sink = sink;
    this.fallback?.onInbound(sink);
  }

  initialize(): Promise<void> {
    return this.fallback?.initialize?.() ?? Promise.resolve();
  }

  stopReceiving(): Promise<void> {
    return this.fallback?.stopReceiving?.() ?? Promise.resolve();
  }

  async shutdown(): Promise<void> {
    const surfaces = [...this.cached.values()].map((entry) => entry.surface);
    this.cached.clear();
    await Promise.all(
      surfaces.map((surface) => bestEffort("shut down personal Linq surface", surface.shutdown())),
    );
    await this.fallback?.shutdown?.();
  }

  handleWebhook(provider: string, request: Request): Promise<Response> | null {
    return this.fallback?.handleWebhook(provider, request) ?? null;
  }

  handleInstallationWebhook(
    provider: string,
    installationId: string,
    request: Request,
  ): Promise<Response> | null {
    if (!isPersonalLinqProvider(provider)) {
      return this.fallback?.handleInstallationWebhook?.(provider, installationId, request) ?? null;
    }
    return this.dispatchInstallationWebhook(provider, installationId, request);
  }

  async sendToThread(
    request: MessagingSendRequest,
    context: AdapterContext,
  ): Promise<MessagingSendResult> {
    const scoped = parseScopedThread(request.threadId);
    if (!scoped) {
      if (!this.fallback) throw new Error("Messaging provider unavailable");
      return this.fallback.sendToThread(request, context);
    }
    const loaded = await this.store.load(scoped.provider, scoped.installationId);
    if (!loaded || (context.spaceId && loaded.spaceId !== context.spaceId)) {
      throw new Error("Personal Linq connection is not available");
    }
    const entry = await this.mount(loaded);
    const result = await entry.surface.sendToThread(
      { ...request, threadId: scoped.rawThreadId },
      context,
    );
    return { ...result, handle: `${loaded.id}:${result.handle}` };
  }

  async openDirectThread(
    provider: string,
    address: string,
    context: AdapterContext,
  ): Promise<string> {
    if (isPersonalLinqProvider(provider)) {
      const scoped = parseScopedAddress(address);
      if (scoped) {
        const loaded = await this.store.load(provider, scoped.installationId);
        if (!loaded || (context.spaceId && loaded.spaceId !== context.spaceId)) {
          throw new Error("Personal Linq connection is not available");
        }
        const entry = await this.mount(loaded);
        const rawThreadId = await entry.surface.openDirectThread(
          provider,
          scoped.rawAddress,
          context,
        );
        return scopePersonalThread(provider, loaded.id, rawThreadId);
      }
    }
    if (!this.fallback) throw new Error("Messaging provider unavailable");
    return this.fallback.openDirectThread(provider, address, context);
  }

  async acknowledge(threadId: string, handle: string, context: AdapterContext): Promise<void> {
    const scoped = parseScopedThread(threadId);
    if (!scoped) {
      await this.fallback?.acknowledge(threadId, handle, context);
      return;
    }
    const loaded = await this.store.load(scoped.provider, scoped.installationId);
    if (!loaded || (context.spaceId && loaded.spaceId !== context.spaceId)) return;
    const entry = await this.mount(loaded);
    const prefix = `${loaded.id}:`;
    const rawHandle = handle.startsWith(prefix) ? handle.slice(prefix.length) : handle;
    await entry.surface.acknowledge(scoped.rawThreadId, rawHandle, context);
  }

  private async dispatchInstallationWebhook(
    provider: PersonalLinqProvider,
    installationId: string,
    request: Request,
  ): Promise<Response> {
    if (!INSTALLATION_ID_RE.test(installationId)) {
      return new Response("Unknown provider", { status: 404 });
    }
    const loaded = await this.store.load(provider, installationId);
    if (!loaded) {
      await this.evict(installationId);
      return new Response("Unknown provider", { status: 404 });
    }
    const entry = await this.mount(loaded);
    return (
      (await entry.surface.handleWebhook(provider, request)) ??
      new Response("Unknown provider", { status: 404 })
    );
  }

  private async mount(loaded: LoadedPersonalLinq): Promise<CachedPersonalSurface> {
    const existing = this.cached.get(loaded.id);
    if (existing && existing.loaded.digest === loaded.digest) {
      existing.loaded = loaded;
      return existing;
    }
    if (existing) {
      this.cached.delete(loaded.id);
      await bestEffort("shut down rotated personal Linq surface", existing.surface.shutdown());
    }
    const platform =
      loaded.config.provider === "linq"
        ? linqDeploymentCodec.mount(loaded.config, this.context)
        : linqWhatsappDeploymentCodec.mount(loaded.config, this.context);
    const surface = new ChatSdkMessagingSurface([platform]);
    const entry: CachedPersonalSurface = { loaded, surface };
    surface.onInbound(async (event) => {
      if (event.type === "message") {
        await this.sink?.(scopePersonalMessage(entry.loaded, event));
        return;
      }
      await this.sink?.({
        ...event,
        handle: `${entry.loaded.id}:${event.handle}`,
      });
    });
    await bestEffort("initialize personal Linq surface", surface.initialize());
    if (this.cached.size >= MAX_CACHED_SURFACES) {
      const oldest = this.cached.keys().next().value;
      if (oldest) await this.evict(oldest);
    }
    this.cached.set(loaded.id, entry);
    return entry;
  }

  private async evict(id: string): Promise<void> {
    const existing = this.cached.get(id);
    if (!existing) return;
    this.cached.delete(id);
    await bestEffort("shut down evicted personal Linq surface", existing.surface.shutdown());
  }
}

function scopePersonalThread(
  provider: PersonalLinqProvider,
  installationId: string,
  threadId: string,
): string {
  if (!threadId.startsWith(`${provider}:`)) {
    throw new Error(`Expected ${provider}: thread id`);
  }
  return `${provider}~${installationId}${threadId.slice(provider.length)}`;
}

function parseScopedThread(
  threadId: string,
): { provider: PersonalLinqProvider; installationId: string; rawThreadId: string } | null {
  for (const provider of PERSONAL_LINQ_PROVIDERS) {
    const prefix = `${provider}~`;
    if (!threadId.startsWith(prefix)) continue;
    const colon = threadId.indexOf(":", prefix.length);
    if (colon < 0) return null;
    const installationId = threadId.slice(prefix.length, colon);
    if (!INSTALLATION_ID_RE.test(installationId)) return null;
    return {
      provider,
      installationId,
      rawThreadId: `${provider}${threadId.slice(colon)}`,
    };
  }
  return null;
}

function parseScopedAddress(
  address: string,
): { installationId: string; rawAddress: string } | null {
  const colon = address.indexOf(":");
  if (colon !== 32) return null;
  const installationId = address.slice(0, colon);
  if (!INSTALLATION_ID_RE.test(installationId)) return null;
  return { installationId, rawAddress: address.slice(colon + 1) };
}

function scopePersonalMessage(
  loaded: LoadedPersonalLinq,
  event: MessagingInboundMessage,
): MessagingInboundMessage {
  return {
    ...event,
    provider: loaded.provider,
    workspaceId: loaded.id,
    installationId: loaded.id,
    installationSpaceId: loaded.spaceId,
    installationBotId: loaded.botId,
    installationUserId: loaded.userId,
    handle: `${loaded.id}:${event.handle}`,
    from: `${loaded.id}:${event.from}`,
    participants: event.participants.map((participant) => `${loaded.id}:${participant}`),
    threadId: scopePersonalThread(loaded.provider, loaded.id, event.threadId),
  };
}
