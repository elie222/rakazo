import type {
  AppTriggerDescriptor,
  AppTriggerProvider,
  AppTriggerSubscribeInput,
  AppTriggerSubscriptionResult,
  AppTriggerUnsubscribeInput,
  AppTriggerWebhookOutcome,
} from "@rakazo/adapter-kit";
import { isRecord } from "@rakazo/core";
import { secretEquals, verifyHexHmac } from "@rakazo/core/node/secret-equals";
import { connectorActorId } from "../../../integrations/connector-accounts.js";
import { ProviderHttpError, providerHttpJson } from "../../../network/provider-http.js";
import type { VerifyWebhookInput } from "../../../triggers/trigger-helpers.js";
import {
  buildDeliveryEvents,
  buildSummaryText,
  deliveryIdOrHash,
  extractScalarFields,
  sanitizeCatalogText,
} from "../../../triggers/trigger-helpers.js";

const API_BASE = "https://api.pipedream.com";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_PIPEDREAM_RESPONSE_BYTES = 1_000_000;
const NON_USER_CONFIGURABLE_PROP_TYPES = new Set(["app", "$.interface.db"]);

interface PipedreamTriggerConfig {
  clientId: string;
  clientSecret: string;
  projectId: string;
  environment: "development" | "production";
  webhookSecret: string;
  identitySecret: string;
}

export function pipedreamTriggerConfigFromEnv(
  values: {
    pipedreamClientId?: string;
    pipedreamClientSecret?: string;
    pipedreamProjectId?: string;
    pipedreamEnvironment?: string;
    encryptionKey: string;
  },
  webhookSecret?: string,
): PipedreamTriggerConfig | undefined {
  const clientId = values.pipedreamClientId?.trim();
  const clientSecret = values.pipedreamClientSecret?.trim();
  const projectId = values.pipedreamProjectId?.trim();
  const secret = webhookSecret?.trim();
  const identitySecret = values.encryptionKey.trim();
  if (!clientId || !clientSecret || !projectId || !secret || !identitySecret) {
    return undefined;
  }
  return {
    clientId,
    clientSecret,
    projectId,
    environment: values.pipedreamEnvironment === "production" ? "production" : "development",
    webhookSecret: secret,
    identitySecret,
  };
}

interface PipedreamTriggerComponent {
  key: string;
  name?: string;
  description?: string;
  app?: { name_slug?: string };
  configurable_props?: Array<{
    name: string;
    type?: string;
    label?: string;
    description?: string;
    optional?: boolean;
  }>;
}

export interface PipedreamTriggersClient {
  listConnectedAccounts(
    userId: string,
    signal?: AbortSignal,
  ): Promise<
    Array<{
      id: string;
      name?: string;
      app?: { name_slug?: string };
    }>
  >;
  listComponents(app?: string, signal?: AbortSignal): Promise<PipedreamTriggerComponent[]>;
  getComponent(key: string, signal?: AbortSignal): Promise<PipedreamTriggerComponent | null>;
  deployTrigger(input: {
    id: string;
    externalUserId: string;
    configuredProps: Record<string, unknown>;
    webhookUrl: string;
    signal?: AbortSignal;
  }): Promise<{ id: string }>;
  deleteTrigger(input: {
    deployedTriggerId: string;
    externalUserId: string;
    signal?: AbortSignal;
  }): Promise<void>;
}

function configurablePropsToSchema(
  props: PipedreamTriggerComponent["configurable_props"],
): Record<string, unknown> | undefined {
  if (!props?.length) return undefined;
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  for (const prop of props) {
    if (
      !prop.name ||
      (prop.type !== undefined && NON_USER_CONFIGURABLE_PROP_TYPES.has(prop.type))
    ) {
      continue;
    }
    const type =
      prop.type === "integer" || prop.type === "boolean" || prop.type === "object"
        ? prop.type
        : prop.type?.endsWith("[]")
          ? "array"
          : "string";
    const description = sanitizeCatalogText(prop.description);
    properties[prop.name] = {
      type,
      ...(description ? { description } : {}),
    };
    if (!prop.optional) required.push(prop.name);
  }
  if (Object.keys(properties).length === 0) return undefined;
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

function toDescriptor(comp: PipedreamTriggerComponent, fallbackApp?: string): AppTriggerDescriptor {
  const app =
    comp.app?.name_slug?.trim().toLowerCase() ||
    fallbackApp?.trim().toLowerCase() ||
    comp.key.split("-")[0]?.toLowerCase() ||
    "pipedream";
  const configSchema = configurablePropsToSchema(comp.configurable_props);
  const label = sanitizeCatalogText(comp.name, 80) || comp.key;
  const description = sanitizeCatalogText(comp.description);
  return {
    app,
    event: comp.key,
    label,
    ...(description ? { description } : {}),
    ...(configSchema ? { configSchema } : {}),
  };
}

function verifyPipedreamSignature(rawBody: string, headers: Headers, secret: string): boolean {
  const auth = headers.get("authorization")?.trim();
  if (auth?.startsWith("Bearer ")) {
    return secretEquals(auth.slice("Bearer ".length).trim(), secret);
  }
  const sig =
    headers.get("x-pipedream-signature")?.trim() || headers.get("x-pd-signature")?.trim() || "";
  const normalized = sig.startsWith("sha256=") ? sig.slice("sha256=".length) : sig;
  return verifyHexHmac(normalized, secret, rawBody);
}

export class HttpPipedreamTriggersClient implements PipedreamTriggersClient {
  private token: { value: string; expiresAt: number } | undefined;
  private tokenPromise: Promise<string> | undefined;

  constructor(
    private readonly config: PipedreamTriggerConfig,
    private readonly fetchImpl?: typeof globalThis.fetch,
  ) {}

  private async accessToken(signal?: AbortSignal): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    if (this.tokenPromise) return this.tokenPromise;
    this.tokenPromise = (async () => {
      let body: { access_token?: string; expires_in?: number };
      try {
        body = await providerHttpJson<{ access_token?: string; expires_in?: number }>({
          url: `${API_BASE}/v1/oauth/token`,
          method: "POST",
          body: {
            grant_type: "client_credentials",
            client_id: this.config.clientId,
            client_secret: this.config.clientSecret,
          },
          timeoutMs: REQUEST_TIMEOUT_MS,
          signal,
          maxBytes: MAX_PIPEDREAM_RESPONSE_BYTES,
          tooLargeMessage: "Pipedream auth response is too large.",
          fetch: this.fetchImpl,
        });
      } catch (error) {
        if (error instanceof ProviderHttpError) {
          throw new Error(`Pipedream auth failed (${error.status})`);
        }
        throw error;
      }
      if (!body.access_token) throw new Error("Pipedream auth returned no access token");
      this.token = {
        value: body.access_token,
        expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
      };
      return this.token.value;
    })().finally(() => {
      this.tokenPromise = undefined;
    });
    return this.tokenPromise;
  }

  private async request<T>(
    path: string,
    options: { method?: string; body?: unknown; signal?: AbortSignal } = {},
  ): Promise<T> {
    const token = await this.accessToken(options.signal);
    try {
      return await providerHttpJson<T>({
        url: `${API_BASE}${path}`,
        method: options.method,
        bearerToken: token,
        headers: { "x-pd-environment": this.config.environment },
        body: options.body,
        timeoutMs: REQUEST_TIMEOUT_MS,
        signal: options.signal,
        maxBytes: MAX_PIPEDREAM_RESPONSE_BYTES,
        tooLargeMessage: "Pipedream response is too large.",
        fetch: this.fetchImpl,
      });
    } catch (error) {
      if (error instanceof ProviderHttpError) {
        throw new Error(`Pipedream request failed (${error.status})`);
      }
      throw error;
    }
  }

  async listConnectedAccounts(userId: string, signal?: AbortSignal) {
    const query = new URLSearchParams({ external_user_id: userId });
    const res = await this.request<{
      data?: Array<{ id: string; name?: string; app?: { name_slug?: string } }>;
    }>(`/v1/connect/${encodeURIComponent(this.config.projectId)}/accounts?${query}`, { signal });
    return res.data ?? [];
  }

  async listComponents(app?: string, signal?: AbortSignal) {
    const query = new URLSearchParams({ component_type: "trigger" });
    if (app) query.set("app", app);
    const res = await this.request<{ data?: PipedreamTriggerComponent[] }>(
      `/v1/connect/${encodeURIComponent(this.config.projectId)}/components?${query}`,
      { signal },
    );
    return res.data ?? [];
  }

  async getComponent(key: string, signal?: AbortSignal) {
    try {
      const res = await this.request<{ data?: PipedreamTriggerComponent }>(
        `/v1/connect/${encodeURIComponent(this.config.projectId)}/components/${encodeURIComponent(key)}`,
        { signal },
      );
      return res.data ?? null;
    } catch {
      return null;
    }
  }

  async deployTrigger(input: {
    id: string;
    externalUserId: string;
    configuredProps: Record<string, unknown>;
    webhookUrl: string;
    signal?: AbortSignal;
  }) {
    const res = await this.request<{ data?: { id?: string }; id?: string }>(
      `/v1/connect/${encodeURIComponent(this.config.projectId)}/triggers/deploy`,
      {
        method: "POST",
        body: {
          id: input.id,
          external_user_id: input.externalUserId,
          configured_props: input.configuredProps,
          webhook_url: input.webhookUrl,
        },
        signal: input.signal,
      },
    );
    const id = res.data?.id ?? res.id;
    if (!id) throw new Error("Pipedream deployTrigger returned no trigger id");
    return { id };
  }

  async deleteTrigger(input: {
    deployedTriggerId: string;
    externalUserId: string;
    signal?: AbortSignal;
  }) {
    const query = new URLSearchParams({ external_user_id: input.externalUserId });
    await this.request(
      `/v1/connect/${encodeURIComponent(this.config.projectId)}/deployed-triggers/${encodeURIComponent(input.deployedTriggerId)}?${query}`,
      { method: "DELETE", signal: input.signal },
    );
  }
}

export class PipedreamTriggerProvider implements AppTriggerProvider {
  private readonly client: PipedreamTriggersClient;

  constructor(
    private readonly config: PipedreamTriggerConfig,
    clientOverride?: PipedreamTriggersClient,
  ) {
    this.client = clientOverride ?? new HttpPipedreamTriggersClient(config);
  }

  describe() {
    return {
      id: "pipedream",
      name: "Pipedream",
      contractVersion: "1.0.0" as const,
      adapterVersion: "0.1.0",
      capabilities: {
        oauth: false,
        renewable: false,
        apps: [],
      },
    };
  }

  listTriggers() {
    return [];
  }

  async listTriggerTypes(input: { app?: string }): Promise<readonly AppTriggerDescriptor[]> {
    const components = await this.client.listComponents(input.app);
    return components.map((comp) => toDescriptor(comp, input.app));
  }

  async getTriggerType(slug: string): Promise<AppTriggerDescriptor | null> {
    const comp = await this.client.getComponent(slug);
    return comp ? toDescriptor(comp) : null;
  }

  async listConnectedAccounts(input: { spaceId?: string; userId: string }) {
    const externalUserId = connectorActorId(this.config.identitySecret, {
      spaceId: input.spaceId ?? "",
      userId: input.userId,
    });
    const accounts = await this.client.listConnectedAccounts(externalUserId);
    return accounts
      .filter((item) => Boolean(item.id && item.app?.name_slug))
      .map((item) => {
        const app = item.app!.name_slug!.trim().toLowerCase();
        return {
          app,
          externalAccountId: item.id,
          label: item.name?.trim() || `${app} (${item.id.slice(0, 8)})`,
          credentials: { externalUserId },
        };
      });
  }

  async subscribe(input: AppTriggerSubscribeInput): Promise<AppTriggerSubscriptionResult> {
    const externalUserId =
      typeof input.credentials.externalUserId === "string" && input.credentials.externalUserId
        ? input.credentials.externalUserId
        : input.accountId;
    const configuredProps: Record<string, unknown> = {
      ...(input.config ?? {}),
      [input.app]: { authProvisionId: input.externalAccountId },
    };
    const deployed = await this.client.deployTrigger({
      id: input.event,
      externalUserId,
      configuredProps,
      webhookUrl: input.webhookUrl,
    });
    return { externalId: deployed.id };
  }

  async unsubscribe(input: AppTriggerUnsubscribeInput): Promise<void> {
    const externalUserId =
      typeof input.credentials.externalUserId === "string" && input.credentials.externalUserId
        ? input.credentials.externalUserId
        : input.externalAccountId;
    await this.client.deleteTrigger({
      deployedTriggerId: input.externalId,
      externalUserId,
    });
  }

  async verifyAndParseWebhook(input: VerifyWebhookInput): Promise<AppTriggerWebhookOutcome> {
    if (!verifyPipedreamSignature(input.rawBody, input.headers, this.config.webhookSecret)) {
      return { kind: "unauthorized" };
    }
    let parsed: Record<string, unknown>;
    try {
      const json: unknown = JSON.parse(input.rawBody);
      if (!isRecord(json)) return { kind: "ignored" };
      parsed = json;
    } catch {
      return { kind: "ignored" };
    }

    const externalAccountId =
      (typeof parsed.auth_provision_id === "string" && parsed.auth_provision_id.trim()) ||
      (typeof parsed.account_id === "string" && parsed.account_id.trim()) ||
      "";
    if (!externalAccountId) return { kind: "ignored" };

    const accounts = await input.loadAccounts(externalAccountId);
    if (accounts.length === 0) return { kind: "ignored" };

    const deployedTriggerId =
      (typeof parsed.deployed_trigger_id === "string" && parsed.deployed_trigger_id.trim()) ||
      (typeof parsed.trigger_id === "string" && parsed.trigger_id.trim()) ||
      "";
    const matchedAccounts = deployedTriggerId
      ? accounts.filter((a) => a.externalTriggerId === deployedTriggerId)
      : accounts;
    if (matchedAccounts.length === 0) return { kind: "ignored" };

    const eventSlug =
      (typeof parsed.component_key === "string" && parsed.component_key.trim()) ||
      (typeof parsed.event_type === "string" && parsed.event_type.trim()) ||
      "event";
    const app =
      (typeof parsed.app === "string" && parsed.app.trim().toLowerCase()) ||
      eventSlug.split("-")[0]?.toLowerCase() ||
      "pipedream";
    const payload = isRecord(parsed.event) ? parsed.event : parsed;
    const fields = extractScalarFields(payload);
    const deliveryId = deliveryIdOrHash(
      typeof parsed.id === "string" ? parsed.id.trim() : undefined,
      input.rawBody,
    );

    return {
      kind: "events",
      events: buildDeliveryEvents({
        provider: "pipedream",
        app,
        event: eventSlug,
        deliveryId,
        accounts: matchedAccounts,
        fields,
        payload,
        summaryText: buildSummaryText(eventSlug, fields),
      }),
    };
  }
}
