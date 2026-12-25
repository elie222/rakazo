import type { AdapterDescriptor } from "./types.js";

interface AppTriggerCapabilities {
  /** Whether this provider owns its own OAuth connection flow. */
  oauth: boolean;
  /** Whether upstream subscriptions expire and require periodic renewal. */
  renewable: boolean;
  /** App slugs this provider can deliver push triggers for. */
  apps: readonly string[];
}

interface AppTriggerDescriptor {
  app: string;
  event: string;
  label: string;
  fields?: readonly string[];
}

export interface AppTriggerSubscribeInput {
  accountId: string;
  externalAccountId: string;
  app: string;
  event: string;
  credentials: Record<string, unknown>;
  webhookUrl: string;
}

export interface AppTriggerSubscriptionResult {
  externalId: string;
  cursor?: string;
  expiresAt?: Date;
}

export interface AppTriggerUnsubscribeInput {
  externalId: string;
  externalAccountId: string;
  app: string;
  event: string;
  credentials: Record<string, unknown>;
}

export interface AppTriggerRenewInput {
  externalId: string;
  externalAccountId: string;
  app: string;
  event: string;
  credentials: Record<string, unknown>;
  webhookUrl: string;
}

interface AppTriggerStoredAccount {
  accountId: string;
  spaceId: string;
  userId: string;
  externalAccountId: string;
  credentials: Record<string, unknown>;
  cursor: string | null;
}

export interface NormalizedAppTriggerEvent {
  provider: string;
  app: string;
  event: string;
  accountId: string;
  spaceId: string;
  userId: string;
  idempotencyKey: string;
  fields: Record<string, string | number | boolean | readonly string[]>;
  payload: Record<string, unknown>;
  summaryText: string;
}

export type AppTriggerWebhookOutcome =
  | { kind: "unauthorized" }
  | { kind: "ignored" }
  | {
      kind: "events";
      events: NormalizedAppTriggerEvent[];
      /** Cursor value to persist after delivery succeeds (only advances monotonically). */
      cursorUpdates?: Array<{ accountId: string; cursor: string }>;
    };

export interface AppTriggerOAuthExchangeResult {
  externalAccountId: string;
  label: string;
  credentials: Record<string, unknown>;
}

/**
 * Provider-neutral contract for external push event triggers.
 */
export interface AppTriggerProvider {
  describe(): AdapterDescriptor<AppTriggerCapabilities>;
  listTriggers(): readonly AppTriggerDescriptor[];
  subscribe(input: AppTriggerSubscribeInput): Promise<AppTriggerSubscriptionResult>;
  unsubscribe(input: AppTriggerUnsubscribeInput): Promise<void>;
  renew?(input: AppTriggerRenewInput): Promise<AppTriggerSubscriptionResult>;
  verifyAndParseWebhook(input: {
    rawBody: string;
    headers: Headers;
    loadAccounts(externalAccountId: string): Promise<AppTriggerStoredAccount[]>;
  }): Promise<AppTriggerWebhookOutcome>;
  buildOAuthUrl?(input: { state: string; redirectUri: string }): string;
  exchangeOAuthCode?(input: {
    code: string;
    redirectUri: string;
  }): Promise<AppTriggerOAuthExchangeResult>;
  listConnectedAccounts?(input: { userId: string }): Promise<
    Array<{
      app: string;
      externalAccountId: string;
      label: string;
      credentials?: Record<string, unknown>;
    }>
  >;
}
