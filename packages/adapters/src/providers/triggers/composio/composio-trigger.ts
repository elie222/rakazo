import { createHash } from "node:crypto";
import type {
  AppTriggerProvider,
  AppTriggerSubscribeInput,
  AppTriggerSubscriptionResult,
  AppTriggerUnsubscribeInput,
  AppTriggerWebhookOutcome,
  NormalizedAppTriggerEvent,
} from "@rakazo/adapter-kit";

interface ComposioTriggerConfig {
  apiKey: string;
  webhookSecret: string;
}

export function composioTriggerConfigFromEnv(env: {
  COMPOSIO_API_KEY?: string;
  COMPOSIO_WEBHOOK_SECRET?: string;
}): ComposioTriggerConfig | undefined {
  const apiKey = env.COMPOSIO_API_KEY?.trim();
  const webhookSecret = env.COMPOSIO_WEBHOOK_SECRET?.trim();
  if (!apiKey || !webhookSecret) return undefined;
  return { apiKey, webhookSecret };
}

export interface ComposioTriggersClient {
  create(
    userId: string,
    slug: string,
    body?: { connectedAccountId?: string },
  ): Promise<{ triggerId: string }>;
  delete(triggerId: string): Promise<unknown>;
  listConnectedAccounts?(userId: string): Promise<
    Array<{
      id: string;
      toolkit?: { slug?: string };
    }>
  >;
  verifyWebhook(params: {
    payload: string;
    signature: string;
    id: string;
    timestamp: string;
    secret: string;
  }): Promise<{
    payload: {
      triggerSlug?: string;
      userId?: string;
      connectedAccountId?: string;
      id?: string;
      payload?: Record<string, unknown>;
      originalPayload?: Record<string, unknown>;
      metadata?: {
        id?: string;
        triggerName?: string;
        connection?: {
          connectedAccountNanoId?: string;
          id?: string;
        };
      };
    };
  }>;
}

function appFromTriggerSlug(slug: string): string {
  const prefix = slug.split("_")[0]?.trim().toLowerCase();
  return prefix || "composio";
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
    if (value && lines.length < 10) {
      lines.push(`${key}: ${value}`);
    }
  }
  return lines.join("\n");
}

export class ComposioTriggerProvider implements AppTriggerProvider {
  private clientPromise?: Promise<ComposioTriggersClient>;

  constructor(
    private readonly config: ComposioTriggerConfig,
    private readonly clientOverride?: ComposioTriggersClient,
  ) {}

  private async getClient(): Promise<ComposioTriggersClient> {
    if (this.clientOverride) return this.clientOverride;
    this.clientPromise ??= (async () => {
      const { Composio } = await import("@composio/core");
      const sdk = new Composio({ apiKey: this.config.apiKey });
      return {
        create: (userId, slug, body) => sdk.triggers.create(userId, slug, body),
        delete: (triggerId) => sdk.triggers.delete(triggerId),
        listConnectedAccounts: async (userId) => {
          const page = await sdk.connectedAccounts.list({
            userIds: [userId],
            statuses: ["ACTIVE"],
          });
          return page.items.map((item) => ({
            id: item.id,
            toolkit: item.toolkit ? { slug: item.toolkit.slug } : undefined,
          }));
        },
        verifyWebhook: (params) => sdk.triggers.verifyWebhook(params),
      };
    })();
    return this.clientPromise;
  }

  describe() {
    return {
      id: "composio",
      name: "Composio",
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

  async listConnectedAccounts(input: { userId: string }) {
    const client = await this.getClient();
    if (!client.listConnectedAccounts) return [];
    const items = await client.listConnectedAccounts(input.userId);
    return items
      .filter((item) => Boolean(item.id && item.toolkit?.slug))
      .map((item) => {
        const app = item.toolkit!.slug!.trim().toLowerCase();
        return {
          app,
          externalAccountId: item.id,
          label: `${app} (${item.id.slice(0, 8)})`,
          credentials: { composioUserId: input.userId },
        };
      });
  }

  async subscribe(input: AppTriggerSubscribeInput): Promise<AppTriggerSubscriptionResult> {
    const client = await this.getClient();
    const composioUserId =
      typeof input.credentials.composioUserId === "string" && input.credentials.composioUserId
        ? input.credentials.composioUserId
        : input.accountId;
    const created = await client.create(composioUserId, input.event, {
      connectedAccountId: input.externalAccountId,
    });
    return { externalId: created.triggerId };
  }

  async unsubscribe(input: AppTriggerUnsubscribeInput): Promise<void> {
    const client = await this.getClient();
    await client.delete(input.externalId);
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
      }>
    >;
  }): Promise<AppTriggerWebhookOutcome> {
    const signature =
      input.headers.get("webhook-signature")?.trim() ||
      input.headers.get("svix-signature")?.trim() ||
      "";
    const id =
      input.headers.get("webhook-id")?.trim() || input.headers.get("svix-id")?.trim() || "";
    const timestamp =
      input.headers.get("webhook-timestamp")?.trim() ||
      input.headers.get("svix-timestamp")?.trim() ||
      "";
    if (!signature || !id || !timestamp) return { kind: "unauthorized" };

    const client = await this.getClient();
    let verified: Awaited<ReturnType<ComposioTriggersClient["verifyWebhook"]>>;
    try {
      verified = await client.verifyWebhook({
        payload: input.rawBody,
        signature,
        id,
        timestamp,
        secret: this.config.webhookSecret,
      });
    } catch {
      return { kind: "unauthorized" };
    }

    const parsed = verified.payload;
    const connectedAccountId =
      parsed.connectedAccountId?.trim() ||
      parsed.metadata?.connection?.connectedAccountNanoId?.trim() ||
      parsed.metadata?.connection?.id?.trim();
    if (!connectedAccountId) return { kind: "ignored" };

    const accounts = await input.loadAccounts(connectedAccountId);
    if (accounts.length === 0) return { kind: "ignored" };

    const eventSlug = parsed.triggerSlug?.trim() || parsed.metadata?.triggerName?.trim() || "event";
    const app = appFromTriggerSlug(eventSlug);
    const payload =
      parsed.payload && typeof parsed.payload === "object"
        ? parsed.payload
        : parsed.originalPayload && typeof parsed.originalPayload === "object"
          ? parsed.originalPayload
          : {};
    const fields = extractScalarFields(payload);
    const summaryText = buildSummaryText(eventSlug, fields);
    const deliveryId =
      id ||
      parsed.id?.trim() ||
      parsed.metadata?.id?.trim() ||
      createHash("sha256").update(input.rawBody).digest("hex");

    const events: NormalizedAppTriggerEvent[] = accounts.map((account) => ({
      provider: "composio",
      app,
      event: eventSlug,
      accountId: account.accountId,
      spaceId: account.spaceId,
      userId: account.userId,
      idempotencyKey: `composio:${deliveryId}:${account.accountId}`,
      fields,
      payload,
      summaryText,
    }));

    return { kind: "events", events };
  }
}
