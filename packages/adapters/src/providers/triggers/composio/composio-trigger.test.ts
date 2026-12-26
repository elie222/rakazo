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

  it("discovers trigger types with config schemas and forwards triggerConfig on subscribe", async () => {
    const client = fakeClient({
      listTypes: vi.fn(async () => ({
        items: [
          {
            slug: "GITHUB_COMMIT_EVENT",
            name: "New Commit",
            description: "Fires when a commit is pushed",
            toolkit: { slug: "github" },
            config: {
              type: "object",
              properties: { owner: { type: "string" }, repo: { type: "string" } },
              required: ["owner", "repo"],
            },
          },
        ],
      })),
      getType: vi.fn(async (slug) => ({
        slug,
        name: "New Commit",
        toolkit: { slug: "github" },
        config: {
          type: "object",
          properties: { owner: { type: "string" }, repo: { type: "string" } },
        },
      })),
    });
    const provider = new ComposioTriggerProvider(
      { apiKey: "k", webhookSecret: "whsec_test" },
      client,
    );

    const listed = await provider.listTriggerTypes({ app: "github" });
    expect(client.listTypes).toHaveBeenCalledWith({ toolkits: ["github"] });
    expect(listed).toEqual([
      {
        app: "github",
        event: "GITHUB_COMMIT_EVENT",
        label: "New Commit",
        description: "Fires when a commit is pushed",
        configSchema: {
          type: "object",
          properties: { owner: { type: "string" }, repo: { type: "string" } },
          required: ["owner", "repo"],
        },
      },
    ]);

    const detail = await provider.getTriggerType("GITHUB_COMMIT_EVENT");
    expect(detail?.event).toBe("GITHUB_COMMIT_EVENT");

    await provider.subscribe({
      accountId: "acc-1",
      externalAccountId: "ca_gh",
      app: "github",
      event: "GITHUB_COMMIT_EVENT",
      config: { owner: "acme", repo: "web" },
      credentials: { composioUserId: "u_1" },
      webhookUrl: "https://api.example.test/api/v1/triggers/webhook/composio",
    });
    expect(client.create).toHaveBeenCalledWith("u_1", "GITHUB_COMMIT_EVENT", {
      connectedAccountId: "ca_gh",
      triggerConfig: { owner: "acme", repo: "web" },
    });
  });

  it("scopes webhook delivery to the matching externalTriggerId and configHash", async () => {
    const client = fakeClient({
      verifyWebhook: vi.fn(async () => ({
        payload: {
          triggerSlug: "GITHUB_COMMIT_EVENT",
          connectedAccountId: "ca_gh",
          metadata: { id: "trg_web" },
          payload: { repository: "acme/web" },
        },
      })),
    });
    const provider = new ComposioTriggerProvider(
      { apiKey: "k", webhookSecret: "whsec_test" },
      client,
    );

    const outcome = await provider.verifyAndParseWebhook({
      rawBody: "{}",
      headers: new Headers({
        "webhook-signature": "v1,sig",
        "webhook-id": "msg_99",
        "webhook-timestamp": "1700000000",
      }),
      loadAccounts: async () => [
        {
          accountId: "acc-1",
          spaceId: "space-1",
          userId: "user-1",
          externalAccountId: "ca_gh",
          credentials: {},
          cursor: null,
          externalTriggerId: "trg_web",
          configHash: "hash_web",
        },
        {
          accountId: "acc-1",
          spaceId: "space-1",
          userId: "user-1",
          externalAccountId: "ca_gh",
          credentials: {},
          cursor: null,
          externalTriggerId: "trg_api",
          configHash: "hash_api",
        },
      ],
    });
    expect(outcome.kind).toBe("events");
    if (outcome.kind !== "events") return;
    expect(outcome.events).toHaveLength(1);
    expect(outcome.events[0]?.configHash).toBe("hash_web");

    // Unknown trigger ID must be ignored rather than falling back to unrelated subscriptions.
    const unknown = await provider.verifyAndParseWebhook({
      rawBody: "{}",
      headers: new Headers({
        "webhook-signature": "v1,sig",
        "webhook-id": "msg_100",
        "webhook-timestamp": "1700000000",
      }),
      loadAccounts: async () => [
        {
          accountId: "acc-1",
          spaceId: "space-1",
          userId: "user-1",
          externalAccountId: "ca_gh",
          credentials: {},
          cursor: null,
          externalTriggerId: "trg_api",
          configHash: "hash_api",
        },
      ],
    });
    expect(unknown).toEqual({ kind: "ignored" });
  });
});
