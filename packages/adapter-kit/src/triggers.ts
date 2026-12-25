import type { AdapterDescriptor } from "./types.js";

interface AppTriggerCapabilities {
  /** Whether this provider owns its own OAuth connection flow. */
  oauth: boolean;
  /** Whether upstream subscriptions expire and require periodic renewal. */
  renewable: boolean;
  /** App slugs this provider can deliver push triggers for. */
  apps: readonly string[];
}

export interface AppTriggerDescriptor {
  app: string;
  event: string;
  label: string;
  description?: string;
  fields?: readonly string[];
  configSchema?: Record<string, unknown>;
}

export interface AppTriggerSubscribeInput {
  accountId: string;
  externalAccountId: string;
  app: string;
  event: string;
  config?: Record<string, unknown>;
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
  externalTriggerId?: string;
  configHash?: string;
  config?: Record<string, unknown> | null;
}

export interface NormalizedAppTriggerEvent {
  provider: string;
  app: string;
  event: string;
  accountId: string;
  spaceId: string;
  userId: string;
  idempotencyKey: string;
  /** When set, restricts delivery to routines whose `on.app.config` hashes to this value. */
  configHash?: string;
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
  /** Dynamic trigger catalog for providers that span many apps. */
  listTriggerTypes?(input: {
    app?: string;
    userId?: string;
  }): Promise<readonly AppTriggerDescriptor[]>;
  /** Full trigger metadata and config schema for one trigger slug. */
  getTriggerType?(slug: string): Promise<AppTriggerDescriptor | null>;
  subscribe(input: AppTriggerSubscribeInput): Promise<AppTriggerSubscriptionResult>;
  unsubscribe(input: AppTriggerUnsubscribeInput): Promise<void>;
  renew?(input: AppTriggerRenewInput): Promise<AppTriggerSubscriptionResult>;
  verifyAndParseWebhook(input: {
    rawBody: string;
    headers: Headers;
    loadAccounts(externalAccountId: string): Promise<AppTriggerStoredAccount[]>;
    saveCredentials?(accountId: string, credentials: Record<string, unknown>): Promise<void>;
  }): Promise<AppTriggerWebhookOutcome>;
  buildOAuthUrl?(input: { state: string; redirectUri: string }): string;
  exchangeOAuthCode?(input: {
    code: string;
    redirectUri: string;
    installationId?: string;
  }): Promise<AppTriggerOAuthExchangeResult>;
  listConnectedAccounts?(input: { spaceId?: string; userId: string }): Promise<
    Array<{
      app: string;
      externalAccountId: string;
      label: string;
      credentials?: Record<string, unknown>;
    }>
  >;
}
