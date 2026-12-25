import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { GitHubOAuthClient } from "./github-trigger.js";
import { GitHubAppTriggerProvider, githubAppTriggerConfigFromEnv } from "./github-trigger.js";

const CONFIG = {
  appSlug: "rakazo-app",
  clientId: "Iv1.test",
  clientSecret: "gh_client_secret_test",
  webhookSecret: "gh_app_whsec_test",
};

function fakeOAuth(overrides: Partial<GitHubOAuthClient> = {}): GitHubOAuthClient {
  return {
    exchangeCode: vi.fn(async () => ({
      accessToken: "ghu_access_token",
      refreshToken: "ghr_refresh_token",
    })),
    refreshAccessToken: vi.fn(async () => ({ accessToken: "ghu_refreshed" })),
    listUserInstallations: vi.fn(async () => [{ id: 9876543, account: { login: "acme" } }]),
    canReadRepository: vi.fn(async (token, repo) =>
      token === "ghu_access_token" && repo === "acme/web" ? "ok" : "denied",
    ),
    ...overrides,
  };
}

function sign(body: string, secret = CONFIG.webhookSecret): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

describe("GitHubAppTriggerProvider", () => {
  it("stays off until all GitHub App OAuth and webhook env vars are set", () => {
    expect(githubAppTriggerConfigFromEnv({})).toBeUndefined();
    expect(
      githubAppTriggerConfigFromEnv({
        GITHUB_APP_SLUG: "rakazo",
        GITHUB_APP_WEBHOOK_SECRET: "sec",
      }),
    ).toBeUndefined();
    expect(
      githubAppTriggerConfigFromEnv({
        GITHUB_APP_SLUG: "rakazo",
        GITHUB_APP_CLIENT_ID: "cid",
        GITHUB_APP_CLIENT_SECRET: "csec",
        GITHUB_APP_WEBHOOK_SECRET: "sec",
      }),
    ).toEqual({
      appSlug: "rakazo",
      clientId: "cid",
      clientSecret: "csec",
      webhookSecret: "sec",
    });
  });

  it("verifies installation ownership via GitHub OAuth and rejects spoofed installation IDs", async () => {
    const oauth = fakeOAuth();
    const provider = new GitHubAppTriggerProvider(CONFIG, oauth);
    expect(
      provider.buildOAuthUrl({
        state: "state-123",
        redirectUri: "https://api.example.test/api/v1/triggers/oauth/github/callback",
      }),
    ).toBe("https://github.com/apps/rakazo-app/installations/new?state=state-123");

    const account = await provider.exchangeOAuthCode({
      code: "oauth-code-1",
      redirectUri: "https://api.example.test/api/v1/triggers/oauth/github/callback",
      installationId: "9876543",
    });
    expect(oauth.exchangeCode).toHaveBeenCalledWith({
      code: "oauth-code-1",
      redirectUri: "https://api.example.test/api/v1/triggers/oauth/github/callback",
    });
    expect(oauth.listUserInstallations).toHaveBeenCalledWith("ghu_access_token");
    expect(account).toEqual({
      externalAccountId: "9876543",
      label: "GitHub (acme)",
      credentials: {
        installationId: "9876543",
        accessToken: "ghu_access_token",
        refreshToken: "ghr_refresh_token",
      },
    });

    // Another tenant's installation ID not present in /user/installations must be rejected.
    await expect(
      provider.exchangeOAuthCode({
        code: "oauth-code-1",
        redirectUri: "https://api.example.test/api/v1/triggers/oauth/github/callback",
        installationId: "1111111",
      }),
    ).rejects.toThrow("Your GitHub account does not have access to that GitHub App installation.");

    await expect(
      provider.exchangeOAuthCode({
        code: "oauth-code-1",
        redirectUri: "https://api.example.test/api/v1/triggers/oauth/github/callback",
        installationId: "not-a-number",
      }),
    ).rejects.toThrow("Invalid GitHub App installation id.");
  });

  it("verifies X-Hub-Signature-256, filters by repository config, and normalizes workflow_run fields", async () => {
    const provider = new GitHubAppTriggerProvider(CONFIG, fakeOAuth());
    const body = JSON.stringify({
      action: "completed",
      installation: { id: 9876543 },
      repository: { full_name: "acme/web" },
      sender: { login: "alice" },
      workflow_run: {
        head_branch: "main",
        conclusion: "failure",
        pull_requests: [{ number: 42 }],
      },
    });

    const bad = await provider.verifyAndParseWebhook({
      rawBody: body,
      headers: new Headers({
        "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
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
                credentials: { accessToken: "ghu_access_token" },
                cursor: null,
                configHash: "hash_web",
                config: { repository: "acme/web" },
              },
              {
                accountId: "acc-1",
                spaceId: "space-1",
                userId: "user-1",
                externalAccountId: "9876543",
                credentials: { accessToken: "ghu_access_token" },
                cursor: null,
                configHash: "hash_api",
                config: { repository: "acme/api" },
              },
              {
                // Removed collaborator / org member without live read access to acme/web must be denied.
                accountId: "acc-2",
                spaceId: "space-1",
                userId: "user-2",
                externalAccountId: "9876543",
                credentials: { accessToken: "ghu_revoked_user" },
                cursor: null,
                configHash: "",
                config: null,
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
        pull_request: "42",
        event: "workflow_run",
      },
    });
  });
});
