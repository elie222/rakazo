import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GitHubAppTriggerProvider, githubAppTriggerConfigFromEnv } from "./github-trigger.js";

const CONFIG = {
  appSlug: "rakazo-app",
  webhookSecret: "gh_app_whsec_test",
};

function sign(body: string, secret = CONFIG.webhookSecret): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

describe("GitHubAppTriggerProvider", () => {
  it("stays off until GITHUB_APP_SLUG and GITHUB_APP_WEBHOOK_SECRET are set", () => {
    expect(githubAppTriggerConfigFromEnv({})).toBeUndefined();
    expect(githubAppTriggerConfigFromEnv({ GITHUB_APP_SLUG: "rakazo" })).toBeUndefined();
    expect(
      githubAppTriggerConfigFromEnv({
        GITHUB_APP_SLUG: "rakazo",
        GITHUB_APP_WEBHOOK_SECRET: "sec",
      }),
    ).toEqual({ appSlug: "rakazo", webhookSecret: "sec" });
  });

  it("builds installation URL and exchanges installation_id cleanly", async () => {
    const provider = new GitHubAppTriggerProvider(CONFIG);
    expect(
      provider.buildOAuthUrl({
        state: "state-123",
        redirectUri: "https://api.example.test/api/v1/triggers/oauth/github/callback",
      }),
    ).toBe("https://github.com/apps/rakazo-app/installations/new?state=state-123");

    const account = await provider.exchangeOAuthCode({
      code: "9876543",
      redirectUri: "https://api.example.test/api/v1/triggers/oauth/github/callback",
    });
    expect(account).toEqual({
      externalAccountId: "9876543",
      label: "GitHub installation #9876543",
      credentials: { installationId: "9876543" },
    });

    await expect(
      provider.exchangeOAuthCode({
        code: "not-a-number",
        redirectUri: "https://api.example.test/api/v1/triggers/oauth/github/callback",
      }),
    ).rejects.toThrow("Invalid GitHub App installation id.");
  });

  it("verifies X-Hub-Signature-256, filters by repository config, and normalizes workflow_run fields", async () => {
    const provider = new GitHubAppTriggerProvider(CONFIG);
    const body = JSON.stringify({
      action: "completed",
      installation: { id: 9876543 },
      repository: { full_name: "acme/web" },
      sender: { login: "alice" },
      workflow_run: { head_branch: "main", conclusion: "failure" },
    });

    const bad = await provider.verifyAndParseWebhook({
      rawBody: body,
      headers: new Headers({
        "x-hub-signature-256": "sha256=" + "0".repeat(64),
        "x-github-event": "workflow_run",
        "x-github-delivery": "deliv-1",
      }),
      loadAccounts: async () => [],
    });
    expect(bad).toEqual({ kind: "unauthorized" });

    const ok = await provider.verifyAndParseWebhook({
      rawBody: body,
      headers: new Headers({
        "x-hub-signature-256": sign(body),
        "x-github-event": "workflow_run",
        "x-github-delivery": "deliv-1",
      }),
      loadAccounts: async (id) =>
        id === "9876543"
          ? [
              {
                accountId: "acc-1",
                spaceId: "space-1",
                userId: "user-1",
                externalAccountId: "9876543",
                credentials: {},
                cursor: null,
                configHash: "hash_web",
                config: { repository: "acme/web" },
              },
              {
                accountId: "acc-1",
                spaceId: "space-1",
                userId: "user-1",
                externalAccountId: "9876543",
                credentials: {},
                cursor: null,
                configHash: "hash_api",
                config: { repository: "acme/api" },
              },
            ]
          : [],
    });

    expect(ok.kind).toBe("events");
    if (ok.kind !== "events") return;
    expect(ok.events).toHaveLength(1);
    expect(ok.events[0]).toMatchObject({
      provider: "github",
      app: "github",
      event: "workflow_run",
      configHash: "hash_web",
      idempotencyKey: "github:deliv-1:acc-1:hash_web",
      fields: {
        action: "completed",
        repository: "acme/web",
        branch: "main",
        result: "failure",
        from: "alice",
        event: "workflow_run",
      },
    });
  });
});
