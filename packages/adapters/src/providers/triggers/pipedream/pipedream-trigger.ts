import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  AppTriggerDescriptor,
  AppTriggerProvider,
  AppTriggerSubscribeInput,
  AppTriggerSubscriptionResult,
  AppTriggerUnsubscribeInput,
  AppTriggerWebhookOutcome,
  NormalizedAppTriggerEvent,
} from "@rakazo/adapter-kit";
import { connectorActorId } from "../../../integrations/connector-accounts.js";

const API_BASE = "https://api.pipedream.com";
const REQUEST_TIMEOUT_MS = 30_000;

interface PipedreamTriggerConfig {
  clientId: string;
  clientSecret: string;
  projectId: string;
  environment: "development" | "production";
  webhookSecret: string;
  identitySecret: string;
}

export function pipedreamTriggerConfigFromEnv(env: {
  PIPEDREAM_CLIENT_ID?: string;
  PIPEDREAM_CLIENT_SECRET?: string;
  PIPEDREAM_PROJECT_ID?: string;
  PIPEDREAM_ENVIRONMENT?: string;
  PIPEDREAM_WEBHOOK_SECRET?: string;
  ENCRYPTION_KEY?: string;
}): PipedreamTriggerConfig | undefined {
  const clientId = env.PIPEDREAM_CLIENT_ID?.trim();
  const clientSecret = env.PIPEDREAM_CLIENT_SECRET?.trim();
  const projectId = env.PIPEDREAM_PROJECT_ID?.trim();
  const webhookSecret = env.PIPEDREAM_WEBHOOK_SECRET?.trim();
  const identitySecret = env.ENCRYPTION_KEY?.trim();
  if (!clientId || !clientSecret || !projectId || !webhookSecret || !identitySecret) {
    return undefined;
  }
  return {
    clientId,
    clientSecret,
    projectId,
    environment: env.PIPEDREAM_ENVIRONMENT === "production" ? "production" : "development",
    webhookSecret,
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
  listConnectedAccounts(userId: string): Promise<
    Array<{
      id: string;
      name?: string;
      app?: { name_slug?: string };
    }>
  >;
  listComponents(app?: string): Promise<PipedreamTriggerComponent[]>;
  getComponent(key: string): Promise<PipedreamTriggerComponent | null>;
  deployTrigger(input: {
    id: string;
    externalUserId: string;
    configuredProps: Record<string, unknown>;
    webhookUrl: string;
  }): Promise<{ id: string }>;
  deleteTrigger(input: { deployedTriggerId: string; externalUserId: string }): Promise<void>;
}

function sanitizeCatalogText(value: string | undefined, max = 160): string | undefined {
  const cleaned = value?.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function configurablePropsToSchema(
  props: PipedreamTriggerComponent["configurable_props"],
): Record<string, unknown> | undefined {
  if (!props?.length) return undefined;
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  for (const prop of props) {
    // Skip Pipedream's built-in app auth prop and timer/db internals; Rakazo injects app auth.
    if (!prop.name || prop.type === "app" || prop.type === "$.interface.db") continue;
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

function extractScalarFields(payload: Record<string, unknown>): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value === "string" && value.length > 0 && value.length <= 512) {
      fields[key] = value;
    } else if (typeof value === "number" || typeof value === "boolean") {
      fields[key] = String(value);
    }
  }
  return fields;
}

function buildSummaryText(eventSlug: string, fields: Record<string, string>): string {
  const lines = [`Event: ${eventSlug}`];
  for (const [key, value] of Object.entries(fields)) {
    if (value && lines.length < 10) lines.push(`${key}: ${value}`);
  }
  return lines.join("\n");
}

function timingSafeTextEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function verifyPipedreamSignature(rawBody: string, headers: Headers, secret: string): boolean {
  const auth = headers.get("authorization")?.trim();
  if (auth?.startsWith("Bearer ")) {
    return timingSafeTextEqual(auth.slice("Bearer ".length).trim(), secret);
  }
  const sig =
    headers.get("x-pipedream-signature")?.trim() || headers.get("x-pd-signature")?.trim() || "";
  if (!sig) return false;
  const normalized = sig.startsWith("sha256=") ? sig.slice("sha256=".length) : sig;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return timingSafeTextEqual(normalized, expected);
}

class HttpPipedreamTriggersClient implements PipedreamTriggersClient {
  private token: { value: string; expiresAt: number } | undefined;

  constructor(private readonly config: PipedreamTriggerConfig) {}

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const response = await fetch(`${API_BASE}/v1/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "client_credentials",
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Pipedream auth failed (${response.status})`);
    const body = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error("Pipedream auth returned no access token");
    this.token = {
      value: body.access_token,
      expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
    };
    return this.token.value;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const token = await this.accessToken();
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        "x-pd-environment": this.config.environment,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Pipedream request failed (${response.status})`);
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  async listConnectedAccounts(userId: string) {
    const query = new URLSearchParams({ external_user_id: userId });
    const res = await this.request<{
      data?: Array<{ id: string; name?: string; app?: { name_slug?: string } }>;
    }>(`/v1/connect/${encodeURIComponent(this.config.projectId)}/accounts?${query}`);
    return res.data ?? [];
  }

  async listComponents(app?: string) {
    const query = new URLSearchParams({ component_type: "trigger" });
    if (app) query.set("app", app);
    const res = await this.request<{ data?: PipedreamTriggerComponent[] }>(
      `/v1/connect/${encodeURIComponent(this.config.projectId)}/components?${query}`,
    );
    return res.data ?? [];
  }

  async getComponent(key: string) {
    try {
      const res = await this.request<{ data?: PipedreamTriggerComponent }>(
        `/v1/connect/${encodeURIComponent(this.config.projectId)}/components/${encodeURIComponent(key)}`,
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
  }) {
    const res = await this.request<{ data?: { id?: string }; id?: string }>(
      `/v1/connect/${encodeURIComponent(this.config.projectId)}/triggers/deploy`,
      {
        method: "POST",
        body: JSON.stringify({
          id: input.id,
          external_user_id: input.externalUserId,
          configured_props: input.configuredProps,
          webhook_url: input.webhookUrl,
        }),
      },
    );
    const id = res.data?.id ?? res.id;
    if (!id) throw new Error("Pipedream deployTrigger returned no trigger id");
    return { id };
  }

  async deleteTrigger(input: { deployedTriggerId: string; externalUserId: string }) {
    const query = new URLSearchParams({ external_user_id: input.externalUserId });
    await this.request(
      `/v1/connect/${encodeURIComponent(this.config.projectId)}/deployed-triggers/${encodeURIComponent(input.deployedTriggerId)}?${query}`,
      { method: "DELETE" },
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
      [input.app]: { authProvisionId: input.externalAccountId },
      ...(input.config ?? {}),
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

  async verifyAndParseWebhook(input: {
    rawBody: string;
    headers: Headers;
    loadAccounts: (externalAccountId: string) => Promise<
      Array<{
        accountId: string;
        spaceId: string;
        userId: string;
        externalAccountId: string;
        credentials: Record<string, unknown>;
        cursor: string | null;
        externalTriggerId?: string;
        configHash?: string;
      }>
    >;
  }): Promise<AppTriggerWebhookOutcome> {
    if (!verifyPipedreamSignature(input.rawBody, input.headers, this.config.webhookSecret)) {
      return { kind: "unauthorized" };
    }
    let parsed: Record<string, unknown>;
    try {
      const json: unknown = JSON.parse(input.rawBody);
      if (!json || typeof json !== "object" || Array.isArray(json)) return { kind: "ignored" };
      parsed = json as Record<string, unknown>;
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
    const payload =
      parsed.event && typeof parsed.event === "object" && !Array.isArray(parsed.event)
        ? (parsed.event as Record<string, unknown>)
        : parsed;
    const fields = extractScalarFields(payload);
    const summaryText = buildSummaryText(eventSlug, fields);
    const deliveryId =
      (typeof parsed.id === "string" && parsed.id.trim()) ||
      createHash("sha256").update(input.rawBody).digest("hex");

    const events: NormalizedAppTriggerEvent[] = matchedAccounts.map((account) => ({
      provider: "pipedream",
      app,
      event: eventSlug,
      accountId: account.accountId,
      spaceId: account.spaceId,
      userId: account.userId,
      idempotencyKey: account.configHash
        ? `pipedream:${deliveryId}:${account.accountId}:${account.configHash}`
        : `pipedream:${deliveryId}:${account.accountId}`,
      ...(account.configHash !== undefined ? { configHash: account.configHash } : {}),
      fields,
      payload,
      summaryText,
    }));

    return { kind: "events", events };
  }
}
