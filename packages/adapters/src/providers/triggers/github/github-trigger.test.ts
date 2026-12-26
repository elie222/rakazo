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

  it("persists rotated OAuth tokens on 401 refresh and rethrows transient upstream errors", async () => {
    const saveCredentials = vi.fn(async () => undefined);
    const oauth = fakeOAuth({
      canReadRepository: vi
        .fn()
        .mockResolvedValueOnce("unauthorized")
        .mockResolvedValueOnce("ok")
        .mockRejectedValueOnce(new Error("GitHub repository access check failed (503)")),
      refreshAccessToken: vi.fn(async () => ({
        accessToken: "ghu_new",
        refreshToken: "ghr_new",
      })),
    });
    const provider = new GitHubAppTriggerProvider(CONFIG, oauth);
    const body = JSON.stringify({
      action: "completed",
      installation: { id: 9876543 },
      repository: { full_name: "acme/web" },
      workflow_run: { head_branch: "main", conclusion: "failure" },
    });
    const headers = new Headers({
      "x-hub-signature-256": sign(body),
      "x-github-event": "workflow_run",
      "x-github-delivery": "deliv-2",
    });

    const refreshed = await provider.verifyAndParseWebhook({
      rawBody: body,
      headers,
      loadAccounts: async () => [
        {
          accountId: "acc-1",
          spaceId: "space-1",
          userId: "user-1",
          externalAccountId: "9876543",
          credentials: {
            installationId: "9876543",
            accessToken: "ghu_expired",
            refreshToken: "ghr_old",
          },
          cursor: null,
          configHash: "",
          config: null,
        },
      ],
      saveCredentials,
    });
    expect(refreshed.kind).toBe("events");
    expect(saveCredentials).toHaveBeenCalledWith("acc-1", {
      installationId: "9876543",
      accessToken: "ghu_new",
      refreshToken: "ghr_new",
    });

    await expect(
      provider.verifyAndParseWebhook({
        rawBody: body,
        headers,
        loadAccounts: async () => [
          {
            accountId: "acc-1",
            spaceId: "space-1",
            userId: "user-1",
            externalAccountId: "9876543",
            credentials: { accessToken: "ghu_new" },
            cursor: null,
            configHash: "",
            config: null,
          },
        ],
      }),
    ).rejects.toThrow("503");
  });

  it("extracts workflow and trigger fields, suppresses fork head_branch, and prefers signed payload event kind", async () => {
    const provider = new GitHubAppTriggerProvider(CONFIG, fakeOAuth());
    const loadAccounts = async () => [
      {
        accountId: "acc-1",
        spaceId: "space-1",
        userId: "user-1",
        externalAccountId: "9876543",
        credentials: { accessToken: "ghu_access_token" },
        cursor: null,
        configHash: "",
        config: null,
      },
    ];

    const forkBody = JSON.stringify({
      action: "completed",
      installation: { id: 9876543 },
      repository: { id: 10, full_name: "acme/web" },
      workflow: { name: "ci", path: ".github/workflows/ci.yml" },
      workflow_run: {
        name: "ci",
        path: ".github/workflows/ci.yml",
        event: "pull_request",
        head_branch: "main",
        conclusion: "failure",
        head_repository: { id: 99, full_name: "fork-user/web" },
      },
    });
    const fork = await provider.verifyAndParseWebhook({
      rawBody: forkBody,
      headers: new Headers({
        "x-hub-signature-256": sign(forkBody),
        "x-github-event": "workflow_run",
        "x-github-delivery": "deliv-fork",
      }),
      loadAccounts,
    });
    expect(fork.kind).toBe("events");
    if (fork.kind === "events") {
      expect(fork.events[0]?.fields.branch).toBeUndefined();
      expect(fork.events[0]?.fields.workflow).toEqual(["ci", ".github/workflows/ci.yml"]);
      expect(fork.events[0]?.fields.trigger).toBe("pull_request");
    }

    const spoofedBody = JSON.stringify({
      action: "opened",
      installation: { id: 9876543 },
      repository: { id: 10, full_name: "acme/web" },
      issue: { id: 77, number: 5 },
    });
    const spoofed = await provider.verifyAndParseWebhook({
      rawBody: spoofedBody,
      headers: new Headers({
        "x-hub-signature-256": sign(spoofedBody),
        "x-github-event": "workflow_run",
        "x-github-delivery": "deliv-spoof",
      }),
      loadAccounts,
    });
    expect(spoofed.kind).toBe("events");
    if (spoofed.kind === "events") {
      expect(spoofed.events[0]?.event).toBe("issues");
      expect(spoofed.events[0]?.fields.event).toBe("issues");
    }

    const forkCheckBody = JSON.stringify({
      action: "completed",
      installation: { id: 9876543 },
      repository: { id: 10, full_name: "acme/web" },
      check_run: {
        id: 88,
        conclusion: "failure",
        pull_requests: [{ number: 9, head: { ref: "main", repo: { id: 99 } } }],
        check_suite: { head_branch: "main", pull_requests: [] },
      },
    });
    const forkCheck = await provider.verifyAndParseWebhook({
      rawBody: forkCheckBody,
      headers: new Headers({
        "x-hub-signature-256": sign(forkCheckBody),
        "x-github-event": "check_run",
        "x-github-delivery": "deliv-fork-check",
      }),
      loadAccounts,
    });
    expect(forkCheck.kind).toBe("events");
    if (forkCheck.kind === "events") {
      expect(forkCheck.events[0]?.fields.branch).toBeUndefined();
    }
  });
});
