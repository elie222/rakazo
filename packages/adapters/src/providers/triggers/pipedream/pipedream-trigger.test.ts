import { createHmac } from "node:crypto";
import { ResponseTooLargeError } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { PipedreamTriggersClient } from "./pipedream-trigger.js";
import {
  HttpPipedreamTriggersClient,
  PipedreamTriggerProvider,
  pipedreamTriggerConfigFromEnv,
} from "./pipedream-trigger.js";

const CONFIG = {
  clientId: "pd_cid",
  clientSecret: "pd_secret",
  projectId: "proj_1",
  environment: "production" as const,
  webhookSecret: "pd_whsec_test",
  identitySecret: "enc_key_test",
};

function fakeClient(overrides: Partial<PipedreamTriggersClient> = {}): PipedreamTriggersClient {
  return {
    listConnectedAccounts: vi.fn(async () => [
      { id: "apn_123", name: "Acme GitHub", app: { name_slug: "github" } },
    ]),
    listComponents: vi.fn(async () => [
      {
        key: "github-new-commit",
        name: "New Commit",
        description: "Emit on new commits",
        app: { name_slug: "github" },
        configurable_props: [
          { name: "github", type: "app" },
          { name: "repoFullname", type: "string", description: "owner/repo" },
          { name: "branch", type: "string", optional: true },
        ],
      },
    ]),
    getComponent: vi.fn(async (key) => ({
      key,
      name: "New Commit",
      app: { name_slug: "github" },
      configurable_props: [{ name: "repoFullname", type: "string" }],
    })),
    deployTrigger: vi.fn(async () => ({ id: "dc_999" })),
    deleteTrigger: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("PipedreamTriggerProvider", () => {
  it("stays off until Pipedream Connect credentials and PIPEDREAM_WEBHOOK_SECRET are set", () => {
    expect(pipedreamTriggerConfigFromEnv({ encryptionKey: "" })).toBeUndefined();
    expect(
      pipedreamTriggerConfigFromEnv({
        pipedreamClientId: "c",
        pipedreamClientSecret: "s",
        pipedreamProjectId: "p",
        encryptionKey: "enc",
      }),
    ).toBeUndefined();
    expect(
      pipedreamTriggerConfigFromEnv(
        {
          pipedreamClientId: "c",
          pipedreamClientSecret: "s",
          pipedreamProjectId: "p",
          pipedreamEnvironment: "production",
          encryptionKey: "enc",
        },
        "wh",
      ),
    ).toEqual({
      clientId: "c",
      clientSecret: "s",
      projectId: "p",
      environment: "production",
      webhookSecret: "wh",
      identitySecret: "enc",
    });
  });

  it("discovers trigger components with JSON schemas, deploys with configured_props, and deletes", async () => {
    const client = fakeClient();
    const provider = new PipedreamTriggerProvider(CONFIG, client);

    const triggers = await provider.listTriggerTypes({ app: "github" });
    expect(triggers).toEqual([
      {
        app: "github",
        event: "github-new-commit",
        label: "New Commit",
        description: "Emit on new commits",
        configSchema: {
          type: "object",
          properties: {
            repoFullname: { type: "string", description: "owner/repo" },
            branch: { type: "string" },
          },
          required: ["repoFullname"],
        },
      },
    ]);

    const sub = await provider.subscribe({
      accountId: "acc-1",
      externalAccountId: "apn_123",
      app: "github",
      event: "github-new-commit",
      config: { repoFullname: "acme/web" },
      credentials: { externalUserId: "user-1" },
      webhookUrl: "https://api.example.test/api/v1/triggers/webhook/pipedream",
    });
    expect(sub).toEqual({ externalId: "dc_999" });
    expect(client.deployTrigger).toHaveBeenCalledWith({
      id: "github-new-commit",
      externalUserId: "user-1",
      configuredProps: {
        github: { authProvisionId: "apn_123" },
        repoFullname: "acme/web",
      },
      webhookUrl: "https://api.example.test/api/v1/triggers/webhook/pipedream",
    });

    await provider.unsubscribe({
      externalId: "dc_999",
      externalAccountId: "apn_123",
      app: "github",
      event: "github-new-commit",
      credentials: { externalUserId: "user-1" },
    });
    expect(client.deleteTrigger).toHaveBeenCalledWith({
      deployedTriggerId: "dc_999",
      externalUserId: "user-1",
    });
  });

  it("verifies HMAC signatures and routes to the matching deployed trigger configHash", async () => {
    const provider = new PipedreamTriggerProvider(CONFIG, fakeClient());
    const body = JSON.stringify({
      id: "evt_77",
      auth_provision_id: "apn_123",
      deployed_trigger_id: "dc_web",
      component_key: "github-new-commit",
      app: "github",
      event: { repo: "acme/web", sha: "abc123" },
    });
    const sig = createHmac("sha256", CONFIG.webhookSecret).update(body).digest("hex");

    const bad = await provider.verifyAndParseWebhook({
      rawBody: body,
      headers: new Headers({ "x-pipedream-signature": "sha256=wrong" }),
      loadAccounts: async () => [],
    });
    expect(bad).toEqual({ kind: "unauthorized" });

    const ok = await provider.verifyAndParseWebhook({
      rawBody: body,
      headers: new Headers({ "x-pipedream-signature": `sha256=${sig}` }),
      loadAccounts: async () => [
        {
          accountId: "acc-1",
          spaceId: "space-1",
          userId: "user-1",
          externalAccountId: "apn_123",
          credentials: {},
          cursor: null,
          externalTriggerId: "dc_web",
          configHash: "hash_web",
        },
        {
          accountId: "acc-1",
          spaceId: "space-1",
          userId: "user-1",
          externalAccountId: "apn_123",
          credentials: {},
          cursor: null,
          externalTriggerId: "dc_api",
          configHash: "hash_api",
        },
      ],
    });
    expect(ok.kind).toBe("events");
    if (ok.kind !== "events") return;
    expect(ok.events).toHaveLength(1);
    expect(ok.events[0]).toMatchObject({
      provider: "pipedream",
      app: "github",
      event: "github-new-commit",
      configHash: "hash_web",
      idempotencyKey: "pipedream:evt_77:acc-1:hash_web",
      fields: { repo: "acme/web", sha: "abc123" },
    });

    const unknown = await provider.verifyAndParseWebhook({
      rawBody: body,
      headers: new Headers({ "x-pipedream-signature": `sha256=${sig}` }),
      loadAccounts: async () => [
        {
          accountId: "acc-1",
          spaceId: "space-1",
          userId: "user-1",
          externalAccountId: "apn_123",
          credentials: {},
          cursor: null,
          externalTriggerId: "dc_other",
          configHash: "hash_other",
        },
      ],
    });
    expect(unknown).toEqual({ kind: "ignored" });
  });

  it("queries connected accounts using connectorActorId (rkz_ prefix)", async () => {
    const client = fakeClient();
    const provider = new PipedreamTriggerProvider(CONFIG, client);
    const accounts = await provider.listConnectedAccounts({
      spaceId: "space-1",
      userId: "user-1",
    });
    expect(client.listConnectedAccounts).toHaveBeenCalledWith(expect.stringMatching(/^rkz_/));
    expect(accounts[0]?.credentials?.externalUserId).toMatch(/^rkz_/);
  });

  it("keeps the server-bound authProvisionId when trigger config includes the app key", async () => {
    const client = fakeClient();
    const provider = new PipedreamTriggerProvider(CONFIG, client);
    await provider.subscribe({
      accountId: "acc-1",
      externalAccountId: "apn_bound",
      credentials: { externalUserId: "rkz_user_1" },
      app: "github",
      event: "github-new-commit",
      config: {
        github: { authProvisionId: "apn_other" },
        repoFullname: "acme/web",
      },
      webhookUrl: "https://example.test/webhook",
    });
    expect(client.deployTrigger).toHaveBeenCalledWith(
      expect.objectContaining({
        configuredProps: {
          repoFullname: "acme/web",
          github: { authProvisionId: "apn_bound" },
        },
      }),
    );
  });

  it("honors caller abort signal and caps response body size in HttpPipedreamTriggersClient", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller aborted"));
    const fetchAborted: typeof fetch = vi.fn(async (_url, init) => {
      init?.signal?.throwIfAborted();
      return Response.json({ access_token: "tok" });
    });
    const abortedClient = new HttpPipedreamTriggersClient(CONFIG, fetchAborted);
    await expect(abortedClient.listComponents("github", controller.signal)).rejects.toThrow(
      "caller aborted",
    );

    const fetchOversized: typeof fetch = vi.fn(async (url) => {
      if (String(url).endsWith("/v1/oauth/token")) {
        return Response.json({ access_token: "tok", expires_in: 3600 });
      }
      return new Response("x".repeat(1_000_001), { status: 200 });
    });
    const cappedClient = new HttpPipedreamTriggersClient(CONFIG, fetchOversized);
    await expect(cappedClient.listComponents("github")).rejects.toBeInstanceOf(
      ResponseTooLargeError,
    );
  });
});
