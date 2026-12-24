import { describe, expect, it, vi } from "vitest";
import type { ComposioTriggersClient } from "./composio-trigger.js";
import { ComposioTriggerProvider, composioTriggerConfigFromEnv } from "./composio-trigger.js";

function fakeClient(overrides: Partial<ComposioTriggersClient> = {}): ComposioTriggersClient {
  return {
    create: vi.fn(async () => ({ triggerId: "trg_123" })),
    delete: vi.fn(async () => ({ status: "deleted" })),
    verifyWebhook: vi.fn(async () => ({
      payload: {
        triggerSlug: "SLACK_RECEIVE_MESSAGE",
        connectedAccountId: "ca_abc",
        id: "evt_1",
        payload: {
          channel: "general",
          sender: "alice",
          text: "Deploy finished",
        },
      },
    })),
    ...overrides,
  };
}

describe("ComposioTriggerProvider", () => {
  it("stays off until both COMPOSIO_API_KEY and COMPOSIO_WEBHOOK_SECRET are set", () => {
    expect(composioTriggerConfigFromEnv({})).toBeUndefined();
    expect(composioTriggerConfigFromEnv({ COMPOSIO_API_KEY: "k" })).toBeUndefined();
    expect(
      composioTriggerConfigFromEnv({
        COMPOSIO_API_KEY: "k",
        COMPOSIO_WEBHOOK_SECRET: "whsec_test",
      }),
    ).toEqual({ apiKey: "k", webhookSecret: "whsec_test" });
  });

  it("creates and deletes trigger instances via the Composio triggers client", async () => {
    const client = fakeClient();
    const provider = new ComposioTriggerProvider(
      { apiKey: "k", webhookSecret: "whsec_test" },
      client,
    );

    const sub = await provider.subscribe({
      accountId: "acc-1",
      externalAccountId: "ca_abc",
      app: "slack",
      event: "SLACK_RECEIVE_MESSAGE",
      credentials: { composioUserId: "u_1" },
      webhookUrl: "https://api.example.test/api/v1/triggers/webhook/composio",
    });
    expect(sub).toEqual({ externalId: "trg_123" });
    expect(client.create).toHaveBeenCalledWith("u_1", "SLACK_RECEIVE_MESSAGE", {
      connectedAccountId: "ca_abc",
    });

    await provider.unsubscribe({
      externalId: "trg_123",
      externalAccountId: "ca_abc",
      app: "slack",
      event: "SLACK_RECEIVE_MESSAGE",
      credentials: {},
    });
    expect(client.delete).toHaveBeenCalledWith("trg_123");
  });

  it("rejects webhooks without signature headers or with invalid signatures", async () => {
    const client = fakeClient({
      verifyWebhook: vi.fn(async () => {
        throw new Error("Invalid signature");
      }),
    });
    const provider = new ComposioTriggerProvider(
      { apiKey: "k", webhookSecret: "whsec_test" },
      client,
    );

    const missing = await provider.verifyAndParseWebhook({
      rawBody: "{}",
      headers: new Headers(),
      loadAccounts: async () => [],
    });
    expect(missing).toEqual({ kind: "unauthorized" });

    const invalid = await provider.verifyAndParseWebhook({
      rawBody: "{}",
      headers: new Headers({
        "webhook-signature": "v1,bad",
        "webhook-id": "msg_1",
        "webhook-timestamp": "1700000000",
      }),
      loadAccounts: async () => [],
    });
    expect(invalid).toEqual({ kind: "unauthorized" });
  });

  it("verifies and normalizes Composio webhook deliveries for matching accounts", async () => {
    const client = fakeClient();
    const provider = new ComposioTriggerProvider(
      { apiKey: "k", webhookSecret: "whsec_test" },
      client,
    );

    const outcome = await provider.verifyAndParseWebhook({
      rawBody: '{"type":"SLACK_RECEIVE_MESSAGE"}',
      headers: new Headers({
        "webhook-signature": "v1,sig",
        "webhook-id": "msg_42",
        "webhook-timestamp": "1700000000",
      }),
      loadAccounts: async (externalAccountId) =>
        externalAccountId === "ca_abc"
          ? [
              {
                accountId: "acc-1",
                spaceId: "space-1",
                userId: "user-1",
                externalAccountId: "ca_abc",
                credentials: {},
                cursor: null,
              },
            ]
          : [],
    });

    expect(outcome.kind).toBe("events");
    if (outcome.kind !== "events") return;
    expect(outcome.events).toHaveLength(1);
    expect(outcome.events[0]).toMatchObject({
      provider: "composio",
      app: "slack",
      event: "SLACK_RECEIVE_MESSAGE",
      accountId: "acc-1",
      spaceId: "space-1",
      userId: "user-1",
      idempotencyKey: "composio:msg_42:acc-1",
      fields: {
        channel: "general",
        sender: "alice",
        text: "Deploy finished",
      },
    });
  });

  it("discovers active Composio connected accounts for a user", async () => {
    const client = fakeClient({
      listConnectedAccounts: vi.fn(async () => [
        { id: "ca_123456789", toolkit: { slug: "SLACK" } },
      ]),
    });
    const provider = new ComposioTriggerProvider(
      { apiKey: "k", webhookSecret: "whsec_test" },
      client,
    );

    const accounts = await provider.listConnectedAccounts({ userId: "user-1" });
    expect(accounts).toEqual([
      {
        app: "slack",
        externalAccountId: "ca_123456789",
        label: "slack (ca_12345)",
        credentials: { composioUserId: "user-1" },
      },
    ]);
  });
});
