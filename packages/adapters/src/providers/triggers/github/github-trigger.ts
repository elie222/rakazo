import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  AppTriggerDescriptor,
  AppTriggerOAuthExchangeResult,
  AppTriggerProvider,
  AppTriggerSubscribeInput,
  AppTriggerSubscriptionResult,
  AppTriggerUnsubscribeInput,
  AppTriggerWebhookOutcome,
} from "@rakazo/adapter-kit";
import { ClientError, isRecord } from "@rakazo/core";
import type {
  StoredTriggerAccount,
  VerifyWebhookInput,
} from "../../../triggers/trigger-helpers.js";
import { buildDeliveryEvents, deliveryIdOrHash } from "../../../triggers/trigger-helpers.js";
import {
  githubPayloadEvent,
  githubWorkflowValues,
  isForkCiRun,
} from "../../../webhooks/github-payload.js";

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

const GITHUB_FIELDS = [
  "action",
  "repository",
  "branch",
  "workflow",
  "trigger",
  "result",
  "from",
  "pull_request",
] as const;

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
  return isRecord(value) ? value : undefined;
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

  const forkRun = isForkCiRun(payload);
  const branch =
    (forkRun
      ? undefined
      : (text(workflowRun?.head_branch) ?? text(asObject(checkRun?.check_suite)?.head_branch))) ??
    text(asObject(pr?.head)?.ref) ??
    (ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : undefined);
  if (branch) fields.branch = branch;

  const workflows = githubWorkflowValues(payload);
  if (workflows.length === 1) {
    fields.workflow = workflows[0]!;
  } else if (workflows.length > 1) {
    fields.workflow = workflows;
  }

  const trigger = text(workflowRun?.event);
  if (trigger) fields.trigger = trigger;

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
  for (const key of [
    "repository",
    "action",
    "branch",
    "workflow",
    "trigger",
    "result",
    "from",
    "pull_request",
  ]) {
    const val = fields[key];
    if (typeof val === "string" && val) lines.push(`${key}: ${val}`);
    else if (Array.isArray(val) && val.length > 0) lines.push(`${key}: ${val.join(", ")}`);
  }
  return lines.join("\n");
}

class HttpGitHubOAuthClient implements GitHubOAuthClient {
  constructor(private readonly config: GitHubAppTriggerConfig) {}

  private githubApiHeaders(accessToken: string): Record<string, string> {
    return {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${accessToken}`,
      "x-github-api-version": "2022-11-28",
    };
  }

  private async postOAuthToken(
    params: Record<string, string>,
  ): Promise<
    | { ok: true; accessToken: string; refreshToken?: string }
    | { ok: false; reason: "http" | "missing_token" }
  > {
    const response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        ...params,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, reason: "http" };
    }
    const body = (await response.json()) as { access_token?: string; refresh_token?: string };
    if (!body.access_token) return { ok: false, reason: "missing_token" };
    return {
      ok: true,
      accessToken: body.access_token,
      ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
    };
  }

  async exchangeCode(input: {
    code: string;
    redirectUri: string;
  }): Promise<{ accessToken: string; refreshToken?: string }> {
    const result = await this.postOAuthToken({
      code: input.code,
      redirect_uri: input.redirectUri,
    });
    if (!result.ok) {
      throw new ClientError(
        "BAD_REQUEST",
        result.reason === "http"
          ? "Could not verify GitHub authorization code."
          : "GitHub authorization code is invalid or expired.",
      );
    }
    return {
      accessToken: result.accessToken,
      ...(result.refreshToken ? { refreshToken: result.refreshToken } : {}),
    };
  }

  async refreshAccessToken(
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken?: string } | null> {
    const result = await this.postOAuthToken({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    });
    if (!result.ok) return null;
    return {
      accessToken: result.accessToken,
      ...(result.refreshToken ? { refreshToken: result.refreshToken } : {}),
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
          headers: this.githubApiHeaders(accessToken),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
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
        headers: this.githubApiHeaders(accessToken),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    await response.body?.cancel();
    if (response.status === 200) return "ok";
    if (response.status === 401) return "unauthorized";
    if (response.status === 403 || response.status === 404) return "denied";
    throw new Error(`GitHub repository access check failed (${response.status})`);
  }
}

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

  private async hasLiveRepoAccess(
    account: StoredTriggerAccount,
    repoFullName: string,
    saveCredentials?: VerifyWebhookInput["saveCredentials"],
  ): Promise<boolean> {
    const accessToken = text(account.credentials.accessToken);
    if (!accessToken) return false;
    let check = await this.oauthClient.canReadRepository(accessToken, repoFullName);
    if (check !== "unauthorized" || !this.oauthClient.refreshAccessToken) {
      return check === "ok";
    }
    const refreshToken = text(account.credentials.refreshToken);
    if (!refreshToken) return false;
    const refreshed = await this.oauthClient.refreshAccessToken(refreshToken);
    if (!refreshed?.accessToken) return false;
    await saveCredentials?.(account.accountId, {
      ...account.credentials,
      accessToken: refreshed.accessToken,
      ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
    });
    check = await this.oauthClient.canReadRepository(refreshed.accessToken, repoFullName);
    return check === "ok";
  }

  async verifyAndParseWebhook(input: VerifyWebhookInput): Promise<AppTriggerWebhookOutcome> {
    const signature = input.headers.get("x-hub-signature-256")?.trim();
    if (!hasValidSignature(signature, this.config.webhookSecret, input.rawBody)) {
      return { kind: "unauthorized" };
    }

    const headerEvent = input.headers.get("x-github-event")?.trim();
    if (!headerEvent || headerEvent === "ping") return { kind: "ignored" };

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(input.rawBody);
      const obj = asObject(parsed);
      if (!obj) return { kind: "ignored" };
      payload = obj;
    } catch {
      return { kind: "ignored" };
    }

    const eventName = githubPayloadEvent(payload) ?? headerEvent;
    if (eventName === "ping") return { kind: "ignored" };

    const installationId = asObject(payload.installation)?.id;
    if (typeof installationId !== "number" && typeof installationId !== "string") {
      return { kind: "ignored" };
    }
    const externalAccountId = String(installationId);
    const accounts = await input.loadAccounts(externalAccountId);
    if (accounts.length === 0) return { kind: "ignored" };

    const repoFullName = text(asObject(payload.repository)?.full_name)?.toLowerCase();
    if (!repoFullName) return { kind: "ignored" };

    const repoMatchedAccounts = accounts.filter((account) => {
      const wantedRepo = normalizedRepo(account.config);
      return !wantedRepo || wantedRepo === repoFullName;
    });
    const accessCache = new Map<string, Promise<boolean>>();
    const accessResults = await Promise.all(
      repoMatchedAccounts.map((account) => {
        let check = accessCache.get(account.accountId);
        if (!check) {
          check = this.hasLiveRepoAccess(account, repoFullName, input.saveCredentials);
          accessCache.set(account.accountId, check);
        }
        return check;
      }),
    );
    const matchedAccounts = repoMatchedAccounts.filter((_, index) => accessResults[index]);
    if (matchedAccounts.length === 0) return { kind: "ignored" };

    const fields = extractGitHubFields(eventName, payload);
    const deliveryId = deliveryIdOrHash(
      input.headers.get("x-github-delivery")?.trim(),
      input.rawBody,
    );

    return {
      kind: "events",
      events: buildDeliveryEvents({
        provider: "github",
        app: "github",
        event: eventName,
        deliveryId,
        accounts: matchedAccounts,
        fields,
        payload,
        summaryText: buildSummaryText(eventName, fields),
      }),
    };
  }
}
