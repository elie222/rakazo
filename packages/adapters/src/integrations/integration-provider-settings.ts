import type {
  AdapterContext,
  ConnectorCall,
  ConnectorCapabilities,
  ManagedConnectorProvider,
  SecretStore,
} from "@rakazo/adapter-kit";
import type { IntegrationProviderConfig as SubmittedConfig } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import * as z from "zod";
import {
  ComposioConnector,
  sanitizeIntegrationError,
} from "../providers/integration/composio/composio-connector.js";
import { COMPOSIO_CONNECTOR_CAPABILITIES } from "../providers/integration/composio/composio-reads.js";
import { DigitalOceanConnector } from "../providers/integration/digitalocean/digitalocean-connector.js";
import {
  PIPEDREAM_CONNECTOR_CAPABILITIES,
  PipedreamConnector,
} from "../providers/integration/pipedream/pipedream-connector.js";
import { credentialDigest } from "../secrets/credential-digest.js";
import type { SecretCleanup, SecretCleanupDeps } from "../secrets/secret-cleanup.js";
import {
  cleanUpUnsavedSecret,
  finishSecretCleanup,
  recordSecretCleanup,
  savedSecretIn,
} from "../secrets/secret-cleanup.js";

/** Each provider this build has, with the credentials it takes. */
const IntegrationProviderConfigSchema = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("composio"), apiKey: z.string().trim().min(1).max(16384) }),
  z.object({
    provider: z.literal("pipedream"),
    clientId: z.string().trim().min(1).max(512),
    clientSecret: z.string().trim().min(1).max(16384),
    projectId: z.string().trim().min(1).max(512),
    environment: z.enum(["production", "development"]).default("production"),
  }),
  z.object({ provider: z.literal("digitalocean"), token: z.string().trim().min(1).max(16384) }),
]);
type IntegrationProviderConfig = z.infer<typeof IntegrationProviderConfigSchema>;
type IntegrationProviderId = IntegrationProviderConfig["provider"];
const INTEGRATION_PROVIDER_IDS = IntegrationProviderConfigSchema.options.map(
  (option) => option.shape.provider.value,
);

/** Known before a provider is configured, so its tools are vetted the same either way. */
const INTEGRATION_PROVIDER_CAPABILITIES: Record<IntegrationProviderId, ConnectorCapabilities> = {
  digitalocean: { discover: true, oauth: true, secretsBrokered: true },
  composio: COMPOSIO_CONNECTOR_CAPABILITIES,
  pipedream: PIPEDREAM_CONNECTOR_CAPABILITIES,
};

const PLUGIN_SLUG_PROVIDER: IntegrationProviderId = "composio";

/** Resolve persisted credentials on every operation so API and workers observe changes.
 * Cache adapters by ciphertext to preserve sessions without retaining old credentials. */
export class IntegrationProviderSettings {
  private readonly cache = new Map<
    string,
    { ciphertext: string; digest: string; adapter: ManagedConnectorProvider }
  >();
  private pendingRows?: {
    ids: Set<IntegrationProviderId>;
    promise: Promise<Map<string, { id: string; ciphertext: string } | null>>;
  };

  constructor(
    private readonly prisma: PrismaClient,
    private readonly secrets: SecretStore,
    private readonly identitySecret: string,
    private readonly fallbacks: Partial<
      Record<IntegrationProviderId, ManagedConnectorProvider>
    > = {},
    private readonly factory?: (config: IntegrationProviderConfig) => ManagedConnectorProvider,
  ) {
    this.secrets.onChange?.((ref) => {
      for (const [id, entry] of this.cache) if (entry.ciphertext === ref) this.cache.delete(id);
    });
  }

  private create(config: IntegrationProviderConfig): ManagedConnectorProvider {
    if (this.factory) return this.factory(config);
    switch (config.provider) {
      case "composio":
        return new ComposioConnector({ apiKey: config.apiKey });
      case "pipedream":
        return new PipedreamConnector({ ...config, identitySecret: this.identitySecret });
      case "digitalocean":
        return new DigitalOceanConnector({
          token: config.token,
          identitySecret: this.identitySecret,
        });
    }
  }

  /** Whether this build has an integration provider with that id. */
  has(id: string): id is IntegrationProviderId {
    return (INTEGRATION_PROVIDER_IDS as string[]).includes(id);
  }

  async configured(id: string): Promise<boolean> {
    if (!this.has(id)) return false;
    return (
      Boolean(
        await this.prisma.integrationProviderConfig.findUnique({
          where: { id },
          select: { id: true },
        }),
      ) || Boolean(this.fallbacks[id])
    );
  }

  /** The providers this deployment has credentials for. */
  async configuredIds(): Promise<IntegrationProviderId[]> {
    const saved = await this.prisma.integrationProviderConfig.findMany({ select: { id: true } });
    const ids = new Set(saved.map(({ id }) => id));
    return INTEGRATION_PROVIDER_IDS.filter((id) => ids.has(id) || this.fallbacks[id]);
  }

  async resolve(id: string): Promise<ManagedConnectorProvider | undefined> {
    return (await this.prepare(id)).provider;
  }

  private async readConfigRow(
    id: IntegrationProviderId,
  ): Promise<{ id: string; ciphertext: string } | null> {
    if (!this.pendingRows) {
      const ids = new Set<IntegrationProviderId>([id]);
      const promise = Promise.resolve().then(async () => {
        this.pendingRows = undefined;
        const list = [...ids];
        if (
          list.length === 1 ||
          typeof this.prisma.integrationProviderConfig.findMany !== "function"
        ) {
          const single = await this.prisma.integrationProviderConfig.findUnique({
            where: { id: list[0]! },
          });
          return new Map([[list[0]!, single]]);
        }
        const rows = await this.prisma.integrationProviderConfig.findMany({
          where: { id: { in: list } },
        });
        const byId = new Map<string, { id: string; ciphertext: string } | null>(
          list.map((key) => [key, null]),
        );
        for (const row of rows) byId.set(row.id, row);
        return byId;
      });
      this.pendingRows = { ids, promise };
    } else {
      this.pendingRows.ids.add(id);
    }
    const map = await this.pendingRows.promise;
    return map.get(id) ?? null;
  }

  async prepare(
    id: string,
  ): Promise<{ provider: ManagedConnectorProvider | undefined; ref: string | null }> {
    if (!this.has(id)) return { provider: undefined, ref: null };
    const row = await this.readConfigRow(id);
    if (!row) {
      this.cache.delete(id);
      return { provider: this.fallbacks[id], ref: null };
    }
    let invalidated = false;
    const unsubscribe =
      this.secrets.onChange?.((ref) => {
        if (ref === row.ciphertext) invalidated = true;
      }) ?? (() => {});
    try {
      const plaintext = await this.secrets.load(row.ciphertext, integrationProviderRecord(id));
      if (invalidated) return await this.prepare(id);
      const cached = this.cache.get(id);
      const digest = credentialDigest(plaintext);
      if (cached?.ciphertext === row.ciphertext && cached.digest === digest)
        return { provider: cached.adapter, ref: row.ciphertext };
      const config = IntegrationProviderConfigSchema.parse(JSON.parse(plaintext));
      if (config.provider !== id)
        throw new Error("Integration provider configuration does not match");
      const adapter = this.create(config);
      this.cache.set(id, { ciphertext: row.ciphertext, digest, adapter });
      return { provider: adapter, ref: row.ciphertext };
    } finally {
      unsubscribe();
    }
  }

  async save(
    submitted: SubmittedConfig,
    context: AdapterContext,
    jobs: SecretCleanupDeps["jobs"],
  ): Promise<void> {
    if (!this.has(submitted.provider))
      throw new ClientError("BAD_REQUEST", "Unknown integration provider");
    const parsed = IntegrationProviderConfigSchema.safeParse(submitted);
    // The schema's own message could repeat a credential.
    if (!parsed.success) throw new ClientError("BAD_REQUEST", "Could not verify these credentials");
    const config = parsed.data;
    const adapter = this.create(config);
    try {
      // Exercises authenticated access before replacing working credentials.
      await adapter.listConnectedExternalIds(context);
    } catch {
      // Provider errors can contain credentials or account details.
      throw new Error("Could not verify these credentials");
    }
    const id = config.provider;
    const stored = await this.secrets.put(JSON.stringify(config), context, {
      recordId: integrationProviderRecord(id),
    });
    const replaced = await this.prisma
      .$transaction(async (tx) => {
        const current = await tx.integrationProviderConfig.findUnique({ where: { id } });
        await tx.integrationProviderConfig.upsert({
          where: { id },
          create: { id, ciphertext: stored.ciphertext },
          update: { ciphertext: stored.ciphertext },
        });
        await savedSecretIn({ secrets: this.secrets, jobs }, tx, stored.ciphertext);
        if (!current || current.ciphertext === stored.ciphertext) return undefined;
        const cleanup = integrationProviderSecret(id, current.ciphertext);
        await recordSecretCleanup({ secrets: this.secrets, jobs }, tx, cleanup);
        return cleanup;
      })
      .catch(async (error: unknown) => {
        await cleanUpUnsavedSecret(
          this.cleanupDeps(jobs),
          integrationProviderSecret(id, stored.ciphertext),
        );
        throw error;
      });
    // The store may have expired or invalidated this ref while persistence waited.
    // Re-resolve through it before retaining any provider credentials.
    this.cache.delete(id);
    if (replaced) await finishSecretCleanup(this.cleanupDeps(jobs), replaced);
  }

  /** Removes saved credentials; an environment fallback stays. */
  async remove(id: string, jobs: SecretCleanupDeps["jobs"]): Promise<void> {
    if (!this.has(id)) return;
    const removed = await this.prisma.$transaction(async (tx) => {
      const current = await tx.integrationProviderConfig.findUnique({ where: { id } });
      if (!current) return undefined;
      await tx.integrationProviderConfig.delete({ where: { id } });
      const cleanup = integrationProviderSecret(id, current.ciphertext);
      await recordSecretCleanup({ secrets: this.secrets, jobs }, tx, cleanup);
      return cleanup;
    });
    this.cache.delete(id);
    if (removed) await finishSecretCleanup(this.cleanupDeps(jobs), removed);
  }

  private cleanupDeps(jobs: SecretCleanupDeps["jobs"]): SecretCleanupDeps {
    return { prisma: this.prisma, secrets: this.secrets, jobs };
  }

  /**
   * Connected app slugs from the provider whose app ids match plugin slugs, with the refs of
   * the signed-in accounts when the provider lists them. `refsFailed` says that listing was
   * tried and failed, so rows must not be matched to accounts this time.
   */
  async listConnectedPlugins(
    userId: string,
  ): Promise<{ slugs: string[]; refs?: string[]; refsFailed?: boolean }> {
    const provider = await this.resolve(PLUGIN_SLUG_PROVIDER);
    if (!provider) return { slugs: [] };
    const context = {
      userId,
      spaceId: "",
      operationId: "connections.sync",
      traceId: "connections.sync",
      signal: AbortSignal.timeout(15_000),
    };
    let refsFailed = false;
    const [slugs, refs] = await Promise.all([
      provider.listConnectedExternalIds(context),
      provider.listConnectedRefs?.(context).catch((error: unknown) => {
        getLogger().warn("signed-in accounts could not be listed", { error });
        refsFailed = true;
        return undefined;
      }),
    ]);
    return { slugs, refs, refsFailed };
  }

  providers(): ManagedConnectorProvider[] {
    return INTEGRATION_PROVIDER_IDS.map((id) => new ConfiguredIntegrationProvider(id, this));
  }

  /** Warm catalogs for env- and DB-configured providers. Fire-and-forget. */
  warmDirectories(): void {
    for (const id of INTEGRATION_PROVIDER_IDS) {
      void this.resolve(id)
        .then((provider) => provider?.warmDirectory?.())
        .catch((error: unknown) => {
          getLogger().warn(`${id} catalog could not be loaded`, {
            error: sanitizeIntegrationError(error),
          });
        });
    }
  }
}

class ConfiguredIntegrationProvider implements ManagedConnectorProvider {
  readonly personalReader?: ManagedConnectorProvider["personalReader"];
  readonly prepareAccountIdentityLookup?: ManagedConnectorProvider["prepareAccountIdentityLookup"];
  readonly connectedAccountIdentity?: ManagedConnectorProvider["connectedAccountIdentity"];
  readonly resolveConnectedAccountId?: ManagedConnectorProvider["resolveConnectedAccountId"];
  readonly legacySignInLifetimeMs?: number;
  readonly listAccountsBeforeSignIn?: ManagedConnectorProvider["listAccountsBeforeSignIn"];
  readonly cancelAuthorizationRequest?: ManagedConnectorProvider["cancelAuthorizationRequest"];
  readonly revokeUnreferencedAccounts?: ManagedConnectorProvider["revokeUnreferencedAccounts"];

  constructor(
    private readonly id: IntegrationProviderId,
    private readonly settings: IntegrationProviderSettings,
    private readonly prepared?: ManagedConnectorProvider,
  ) {
    // Only a prepared provider is known up front; callers branch on which of these exist.
    this.personalReader = prepared?.personalReader;
    this.prepareAccountIdentityLookup = prepared?.prepareAccountIdentityLookup?.bind(prepared);
    this.connectedAccountIdentity = prepared?.connectedAccountIdentity?.bind(prepared);
    this.resolveConnectedAccountId = prepared?.resolveConnectedAccountId?.bind(prepared);
    this.legacySignInLifetimeMs = prepared?.legacySignInLifetimeMs;
    this.listAccountsBeforeSignIn = prepared?.listAccountsBeforeSignIn?.bind(prepared);
    this.cancelAuthorizationRequest = prepared?.cancelAuthorizationRequest?.bind(prepared);
    this.revokeUnreferencedAccounts = prepared?.revokeUnreferencedAccounts?.bind(prepared);
  }
  async prepareForTransaction() {
    const prepared = await this.settings.prepare(this.id);
    return {
      provider: prepared.provider
        ? new ConfiguredIntegrationProvider(this.id, this.settings, prepared.provider)
        : undefined,
      recheck: async (client: Pick<PrismaClient, "integrationProviderConfig">) => {
        const current = await client.integrationProviderConfig.findUnique({
          where: { id: this.id },
          select: { ciphertext: true },
        });
        return (current?.ciphertext ?? null) === prepared.ref;
      },
    };
  }
  describe() {
    return {
      id: this.id,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: INTEGRATION_PROVIDER_CAPABILITIES[this.id],
    };
  }
  private async resolve() {
    return this.prepared ?? this.settings.resolve(this.id);
  }
  private async required() {
    const provider = await this.resolve();
    if (!provider) throw new Error("Set up an integration provider in Integrations first");
    return provider;
  }
  async catalog(context: AdapterContext, query?: string) {
    return (await this.resolve())?.catalog(context, query) ?? [];
  }
  async listAppTools(context: AdapterContext, externalId: string) {
    const provider = await this.resolve();
    if (!provider) return [];
    return provider.listAppTools
      ? provider.listAppTools(context, externalId)
      : provider.discoverTools(context);
  }
  async discoverTools(context: AdapterContext) {
    return (await this.resolve())?.discoverTools(context) ?? [];
  }
  async listConnectedExternalIds(context: AdapterContext) {
    return (await this.resolve())?.listConnectedExternalIds(context) ?? [];
  }
  async needsReconnect(context: AdapterContext, externalId: string) {
    return (await (await this.resolve())?.needsReconnect?.(context, externalId)) ?? false;
  }
  async listConnectedRefs(context: AdapterContext) {
    return (await this.resolve())?.listConnectedRefs?.(context);
  }
  async listReconnectRefs(context: AdapterContext) {
    return (await (await this.resolve())?.listReconnectRefs?.(context)) ?? [];
  }
  async connectionReady(context: AdapterContext, externalId: string) {
    return (await this.required()).connectionReady(context, externalId);
  }
  async begin(request: Parameters<ManagedConnectorProvider["begin"]>[0], context: AdapterContext) {
    return (await this.required()).begin(request, context);
  }
  async complete(
    request: Parameters<ManagedConnectorProvider["complete"]>[0],
    context: AdapterContext,
  ) {
    return (await this.required()).complete(request, context);
  }
  async revoke(ref: string, context: AdapterContext) {
    return (await this.required()).revoke(ref, context);
  }
  async resolveCall(call: ConnectorCall, context: AdapterContext) {
    const provider = await (call.route ? this.required() : this.resolve());
    return provider?.resolveCall?.(call, context);
  }
  async *execute(call: ConnectorCall, context: AdapterContext) {
    yield* (await this.required()).execute(call, context);
  }
  async declaredReads(call: ConnectorCall, actions: readonly string[], context: AdapterContext) {
    return (await (await this.resolve())?.declaredReads?.(call, actions, context)) ?? new Set();
  }
}

function integrationProviderRecord(id: string) {
  return `integration-provider:${id}`;
}

function integrationProviderSecret(id: string, ref: string): SecretCleanup {
  return { kind: "secret_tables", recordId: integrationProviderRecord(id), ref };
}

export async function prepareManagedConnectorForTransaction(connector: ManagedConnectorProvider) {
  return connector instanceof ConfiguredIntegrationProvider
    ? connector.prepareForTransaction()
    : { provider: connector, recheck: undefined };
}
