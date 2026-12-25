import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  AppTriggerDescriptor,
  AppTriggerOAuthExchangeResult,
  AppTriggerProvider,
  AppTriggerSubscribeInput,
  AppTriggerSubscriptionResult,
  AppTriggerUnsubscribeInput,
  AppTriggerWebhookOutcome,
  NormalizedAppTriggerEvent,
} from "@rakazo/adapter-kit";
import { ClientError } from "@rakazo/core";

const GITHUB_SIGNATURE_RE = /^sha256=[0-9a-f]{64}$/;
const INSTALLATION_ID_RE = /^\d{1,20}$/;
const REQUEST_TIMEOUT_MS = 15_000;

interface GitHubAppTriggerConfig {
  appSlug: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string;
}

export interface GitHubOAuthClient {
  exchangeCode(input: { code: string; redirectUri: string }): Promise<{
    accessToken: string;
    refreshToken?: string;
  }>;
  refreshAccessToken?(refreshToken: string): Promise<{
    accessToken: string;
    refreshToken?: string;
  } | null>;
  listUserInstallations(
    accessToken: string,
  ): Promise<Array<{ id: number; account?: { login?: string } }>>;
  canReadRepository(
    accessToken: string,
    repoFullName: string,
  ): Promise<"ok" | "unauthorized" | "denied">;
}

export function githubAppTriggerConfigFromEnv(env: {
  GITHUB_APP_SLUG?: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
  GITHUB_APP_WEBHOOK_SECRET?: string;
}): GitHubAppTriggerConfig | undefined {
  const appSlug = env.GITHUB_APP_SLUG?.trim();
  const clientId = env.GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_APP_CLIENT_SECRET?.trim();
  const webhookSecret = env.GITHUB_APP_WEBHOOK_SECRET?.trim();
  if (!appSlug || !clientId || !clientSecret || !webhookSecret) return undefined;
  return { appSlug, clientId, clientSecret, webhookSecret };
}

const REPO_CONFIG_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    repository: {
      type: "string",
      description: 'Optional "owner/repo" filter. Omit to receive events from all installed repos.',
    },
  },
};

const GITHUB_FIELDS = ["action", "repository", "branch", "result", "from", "pull_request"] as const;

const GITHUB_TRIGGERS: readonly AppTriggerDescriptor[] = [
  {
    app: "github",
    event: "workflow_run",
    label: "Workflow run",
    description: "GitHub Actions workflow runs (requested, completed, failures)",
    fields: GITHUB_FIELDS,
    configSchema: REPO_CONFIG_SCHEMA,
  },
  {
    app: "github",
    event: "check_run",
    label: "Check run",
    description: "CI check runs on commits and pull requests",
    fields: GITHUB_FIELDS,
    configSchema: REPO_CONFIG_SCHEMA,
  },
  {
    app: "github",
    event: "pull_request",
    label: "Pull request",
    description: "Pull request opened, synchronized, closed, or merged",
    fields: GITHUB_FIELDS,
    configSchema: REPO_CONFIG_SCHEMA,
  },
  {
    app: "github",
    event: "issues",
    label: "Issue",
    description: "Issue opened, edited, labeled, or closed",
    fields: GITHUB_FIELDS,
    configSchema: REPO_CONFIG_SCHEMA,
  },
  {
    app: "github",
    event: "push",
    label: "Push",
    description: "Commits pushed to a branch",
    fields: GITHUB_FIELDS,
    configSchema: REPO_CONFIG_SCHEMA,
  },
  {
    app: "github",
    event: "release",
    label: "Release",
    description: "Repository release published or updated",
    fields: GITHUB_FIELDS,
    configSchema: REPO_CONFIG_SCHEMA,
  },
];

function hasValidSignature(
  signature: string | undefined,
  secret: string,
  rawBody: string,
): boolean {
  if (!signature || !GITHUB_SIGNATURE_RE.test(signature)) return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizedRepo(config: Record<string, unknown> | null | undefined): string | undefined {
  if (!config) return undefined;
  const repo = text(config.repository) ?? text(config.repo);
  if (!repo) return undefined;
  const owner = text(config.owner);
  const full = owner && !repo.includes("/") ? `${owner}/${repo}` : repo;
  return full.toLowerCase();
}

function extractGitHubFields(
  eventName: string,
  payload: Record<string, unknown>,
): Record<string, string | readonly string[]> {
  const fields: Record<string, string | readonly string[]> = {};
  const action = text(payload.action);
  if (action) fields.action = action;

  const repository = text(asObject(payload.repository)?.full_name);
  if (repository) fields.repository = repository;

  const sender = text(asObject(payload.sender)?.login);
  if (sender) fields.from = sender;

  const workflowRun = asObject(payload.workflow_run);
  const checkRun = asObject(payload.check_run);
  const pr = asObject(payload.pull_request);
  const ref = text(payload.ref);

  const branch =
    text(workflowRun?.head_branch) ??
    text(asObject(checkRun?.check_suite)?.head_branch) ??
    text(asObject(pr?.head)?.ref) ??
    (ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined);
  if (branch) fields.branch = branch;

  const result = text(workflowRun?.conclusion) ?? text(checkRun?.conclusion);
  if (result) fields.result = result;

  const prNumbers = new Set<string>();
  if (typeof pr?.number === "number" || typeof pr?.number === "string") {
    prNumbers.add(String(pr.number));
  }
  for (const list of [workflowRun?.pull_requests, checkRun?.pull_requests]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const num = asObject(item)?.number;
      if (typeof num === "number" || typeof num === "string") prNumbers.add(String(num));
    }
  }
  if (prNumbers.size === 1) {
    fields.pull_request = [...prNumbers][0]!;
  } else if (prNumbers.size > 1) {
    fields.pull_request = [...prNumbers];
  }

  fields.event = eventName;
  return fields;
}

function buildSummaryText(
  eventName: string,
  fields: Record<string, string | readonly string[]>,
): string {
  const lines = [`GitHub event: ${eventName}`];
  for (const key of ["repository", "action", "branch", "result", "from", "pull_request"]) {
    const val = fields[key];
    if (typeof val === "string" && val) lines.push(`${key}: ${val}`);
    else if (Array.isArray(val) && val.length > 0) lines.push(`${key}: ${val.join(", ")}`);
  }
  return lines.join("\n");
}

class HttpGitHubOAuthClient implements GitHubOAuthClient {
  constructor(private readonly config: GitHubAppTriggerConfig) {}

  async exchangeCode(input: {
    code: string;
    redirectUri: string;
  }): Promise<{ accessToken: string; refreshToken?: string }> {
    const response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        code: input.code,
        redirect_uri: input.redirectUri,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new ClientError("BAD_REQUEST", "Could not verify GitHub authorization code.");
    }
    const body = (await response.json()) as { access_token?: string; refresh_token?: string };
    if (!body.access_token) {
      throw new ClientError("BAD_REQUEST", "GitHub authorization code is invalid or expired.");
    }
    return {
      accessToken: body.access_token,
      ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
    };
  }

  async refreshAccessToken(
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken?: string } | null> {
    const response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { access_token?: string; refresh_token?: string };
    if (!body.access_token) return null;
    return {
      accessToken: body.access_token,
      ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
    };
  }

  async listUserInstallations(
    accessToken: string,
  ): Promise<Array<{ id: number; account?: { login?: string } }>> {
    const installations: Array<{ id: number; account?: { login?: string } }> = [];
    for (let page = 1; page <= 5; page++) {
      const response = await fetch(
        `https://api.github.com/user/installations?per_page=100&page=${page}`,
        {
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${accessToken}`,
            "x-github-api-version": "2022-11-28",
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        throw new ClientError("FORBIDDEN", "Could not verify GitHub App installation access.");
      }
      const body = (await response.json()) as {
        installations?: Array<{ id: number; account?: { login?: string } }>;
      };
      const items = body.installations ?? [];
      installations.push(...items);
      if (items.length < 100) break;
    }
    return installations;
  }

  async canReadRepository(
    accessToken: string,
    repoFullName: string,
  ): Promise<"ok" | "unauthorized" | "denied"> {
    const parts = repoFullName.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return "denied";
    const [owner, repo] = parts;
    const response = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${accessToken}`,
          "x-github-api-version": "2022-11-28",
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (response.status === 200) return "ok";
    if (response.status === 401) return "unauthorized";
    if (response.status === 403 || response.status === 404) return "denied";
    throw new Error(`GitHub repository access check failed (${response.status})`);
  }
}

/**
 * Native GitHub App push trigger provider.
 *
 * Uses one GitHub App webhook URL (`/api/v1/triggers/webhook/github`) for all installations so
 * users never create per-repo webhooks or copy signing secrets. Installation binding requires a
 * GitHub OAuth user authorization code and verifies installation membership via
 * `GET /user/installations` before associating an installation ID with a Rakazo account.
 */
export class GitHubAppTriggerProvider implements AppTriggerProvider {
  private readonly oauthClient: GitHubOAuthClient;

  constructor(
    private readonly config: GitHubAppTriggerConfig,
    oauthClientOverride?: GitHubOAuthClient,
  ) {
    this.oauthClient = oauthClientOverride ?? new HttpGitHubOAuthClient(config);
  }

  describe() {
    return {
      id: "github",
      name: "GitHub",
      contractVersion: "1.0.0" as const,
      adapterVersion: "0.1.0",
      capabilities: {
        oauth: true,
        renewable: false,
        apps: ["github"],
      },
    };
  }

  listTriggers() {
    return GITHUB_TRIGGERS;
  }

  buildOAuthUrl(input: { state: string; redirectUri: string }): string {
    const query = new URLSearchParams({ state: input.state });
    return `https://github.com/apps/${encodeURIComponent(this.config.appSlug)}/installations/new?${query}`;
  }

  async exchangeOAuthCode(input: {
    code: string;
    redirectUri: string;
    installationId?: string;
  }): Promise<AppTriggerOAuthExchangeResult> {
    const requestedId = input.installationId?.trim();
    if (requestedId && !INSTALLATION_ID_RE.test(requestedId)) {
      throw new ClientError("BAD_REQUEST", "Invalid GitHub App installation id.");
    }
    const tokens = await this.oauthClient.exchangeCode({
      code: input.code,
      redirectUri: input.redirectUri,
    });
    const installations = await this.oauthClient.listUserInstallations(tokens.accessToken);
    const matched = requestedId
      ? installations.find((inst) => String(inst.id) === requestedId)
      : installations.length === 1
        ? installations[0]
        : undefined;
    if (!matched) {
      throw new ClientError(
        "FORBIDDEN",
        "Your GitHub account does not have access to that GitHub App installation.",
      );
    }
    const externalAccountId = String(matched.id);
    const login = text(matched.account?.login);
    return {
      externalAccountId,
      label: login ? `GitHub (${login})` : `GitHub installation #${externalAccountId}`,
      credentials: {
        installationId: externalAccountId,
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      },
    };
  }

  async subscribe(input: AppTriggerSubscribeInput): Promise<AppTriggerSubscriptionResult> {
    // GitHub App installations already deliver all subscribed app events to the single app webhook.
    const repo = normalizedRepo(input.config) ?? "*";
    return { externalId: `github:${input.externalAccountId}:${input.event}:${repo}` };
  }

  async unsubscribe(_input: AppTriggerUnsubscribeInput): Promise<void> {
    // No per-repo webhook is created, so nothing needs to be deleted upstream.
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
        config?: Record<string, unknown> | null;
      }>
    >;
    saveCredentials?: (accountId: string, credentials: Record<string, unknown>) => Promise<void>;
  }): Promise<AppTriggerWebhookOutcome> {
    const signature = input.headers.get("x-hub-signature-256")?.trim();
    if (!hasValidSignature(signature, this.config.webhookSecret, input.rawBody)) {
      return { kind: "unauthorized" };
    }

    const eventName = input.headers.get("x-github-event")?.trim();
    if (!eventName || eventName === "ping") return { kind: "ignored" };

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(input.rawBody);
      const obj = asObject(parsed);
      if (!obj) return { kind: "ignored" };
      payload = obj;
    } catch {
      return { kind: "ignored" };
    }

    const installationId = asObject(payload.installation)?.id;
    if (typeof installationId !== "number" && typeof installationId !== "string") {
      return { kind: "ignored" };
    }
    const externalAccountId = String(installationId);
    const accounts = await input.loadAccounts(externalAccountId);
    if (accounts.length === 0) return { kind: "ignored" };

    const repoFullName = text(asObject(payload.repository)?.full_name)?.toLowerCase();
    if (!repoFullName) return { kind: "ignored" };

    // Verify live repository read access per accountId so removed collaborators lose access immediately
    // and large installations (>1000 repos) never rely on a truncated snapshot.
    const accessCache = new Map<string, boolean>();
    const hasLiveRepoAccess = async (account: {
      accountId: string;
      credentials: Record<string, unknown>;
    }): Promise<boolean> => {
      const cached = accessCache.get(account.accountId);
      if (cached !== undefined) return cached;
      const accessToken = text(account.credentials.accessToken);
      if (!accessToken) {
        accessCache.set(account.accountId, false);
        return false;
      }
      let check = await this.oauthClient.canReadRepository(accessToken, repoFullName);
      if (check === "unauthorized" && this.oauthClient.refreshAccessToken) {
        const refreshToken = text(account.credentials.refreshToken);
        if (refreshToken) {
          const refreshed = await this.oauthClient.refreshAccessToken(refreshToken);
          if (refreshed?.accessToken) {
            await input.saveCredentials?.(account.accountId, {
              ...account.credentials,
              accessToken: refreshed.accessToken,
              ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
            });
            check = await this.oauthClient.canReadRepository(refreshed.accessToken, repoFullName);
          }
        }
      }
      const allowed = check === "ok";
      accessCache.set(account.accountId, allowed);
      return allowed;
    };

    const matchedAccounts = [];
    for (const account of accounts) {
      const wantedRepo = normalizedRepo(account.config);
      if (wantedRepo && wantedRepo !== repoFullName) continue;
      if (await hasLiveRepoAccess(account)) matchedAccounts.push(account);
    }
    if (matchedAccounts.length === 0) return { kind: "ignored" };

    const fields = extractGitHubFields(eventName, payload);
    const summaryText = buildSummaryText(eventName, fields);
    const deliveryId =
      input.headers.get("x-github-delivery")?.trim() ||
      createHash("sha256").update(input.rawBody).digest("hex");

    const events: NormalizedAppTriggerEvent[] = matchedAccounts.map((account) => ({
      provider: "github",
      app: "github",
      event: eventName,
      accountId: account.accountId,
      spaceId: account.spaceId,
      userId: account.userId,
      idempotencyKey: account.configHash
        ? `github:${deliveryId}:${account.accountId}:${account.configHash}`
        : `github:${deliveryId}:${account.accountId}`,
      ...(account.configHash !== undefined ? { configHash: account.configHash } : {}),
      fields,
      payload,
      summaryText,
    }));

    return { kind: "events", events };
  }
}
