import { createHash, randomBytes } from "node:crypto";
import type { SyntheticOAuthAccount } from "./model-oauth-emulator-html.js";
import {
  renderAnthropicAuthorizePage,
  renderAnthropicCodePage,
  renderDeniedPage,
  renderDeviceApprovedPage,
  renderDeviceCodePage,
} from "./model-oauth-emulator-html.js";

const ANTHROPIC_AUTHORIZE_ORIGIN = "https://claude.ai";
const ANTHROPIC_API_ORIGIN = "https://platform.claude.com";
const ANTHROPIC_CODE_CALLBACK = `${ANTHROPIC_API_ORIGIN}/oauth/code/callback`;
const ANTHROPIC_LOOPBACK_CALLBACK = "http://localhost:53692/callback";
const ANTHROPIC_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

const CHATGPT_ORIGIN = "https://auth.openai.com";
const CHATGPT_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CHATGPT_DEVICE_REDIRECT_URI = `${CHATGPT_ORIGIN}/deviceauth/callback`;

const ANTHROPIC_ACCOUNTS: readonly SyntheticOAuthAccount[] = [
  { id: "syn-claude-pro", email: "claude-pro-test@synthetic.invalid", plan: "Pro" },
  { id: "syn-claude-max", email: "claude-max-test@synthetic.invalid", plan: "Max" },
];

const CHATGPT_ACCOUNTS: readonly SyntheticOAuthAccount[] = [
  { id: "syn-chatgpt-plus", email: "chatgpt-plus-test@synthetic.invalid", plan: "Plus" },
  { id: "syn-chatgpt-pro", email: "chatgpt-pro-test@synthetic.invalid", plan: "Pro" },
];

type IssuedAnthropicCode = {
  code: string;
  state: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  account: SyntheticOAuthAccount;
  used: boolean;
  expiresAt: number;
};

type DeviceCodeSession = {
  deviceAuthId: string;
  userCode: string;
  clientId: string;
  status: "pending" | "approved" | "denied" | "consumed";
  account?: SyntheticOAuthAccount;
  authorizationCode?: string;
  codeVerifier?: string;
  expiresAt: number;
};

type IssuedDeviceGrant = {
  code: string;
  codeVerifier: string;
  clientId: string;
  account: SyntheticOAuthAccount;
  used: boolean;
  expiresAt: number;
};

type ModelOAuthEmulatorOptions = {
  /** Override current time in milliseconds (for expiry tests). */
  now?: () => number;
  /** Device-code poll interval in seconds; defaults to 1s for fast offline E2E. */
  devicePollIntervalSeconds?: number;
  /** Code TTL in milliseconds; defaults to 15 minutes. */
  codeTtlMs?: number;
};

type ModelOAuthEmulatorStats = {
  anthropicCodesIssued: number;
  anthropicExchanges: number;
  anthropicRejectedExchanges: number;
  deviceCodesIssued: number;
  devicePolls: number;
  deviceExchanges: number;
};

/**
 * Interactive, strictly test-only OAuth emulator for subscription sign-in flows.
 * Serves both the provider browser pages (authorize, copy-code callback, device-code approval)
 * and the server-side token/device-auth endpoints using synthetic credentials only.
 */
export class ModelOAuthEmulator {
  private readonly now: () => number;
  private readonly devicePollIntervalSeconds: number;
  private readonly codeTtlMs: number;
  private readonly anthropicCodes = new Map<string, IssuedAnthropicCode>();
  private readonly deviceById = new Map<string, DeviceCodeSession>();
  private readonly deviceByUserCode = new Map<string, DeviceCodeSession>();
  private readonly deviceGrants = new Map<string, IssuedDeviceGrant>();
  private nextAnthropicTokenStatus: number | null = null;
  readonly stats: ModelOAuthEmulatorStats = {
    anthropicCodesIssued: 0,
    anthropicExchanges: 0,
    anthropicRejectedExchanges: 0,
    deviceCodesIssued: 0,
    devicePolls: 0,
    deviceExchanges: 0,
  };

  constructor(options: ModelOAuthEmulatorOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.devicePollIntervalSeconds = options.devicePollIntervalSeconds ?? 1;
    this.codeTtlMs = options.codeTtlMs ?? 15 * 60 * 1000;
  }

  /** Force the next Anthropic token exchange to fail with the given HTTP status. */
  failNextAnthropicTokenExchange(status = 500): void {
    this.nextAnthropicTokenStatus = status;
  }

  /**
   * Server-side `fetch` passed to `createApp({ modelOAuthFetch })`.
   * Rejects any URL outside the emulated provider endpoints so no real traffic can leave tests.
   */
  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    request.signal.throwIfAborted();
    const url = new URL(request.url);

    if (
      request.method === "POST" &&
      url.origin === ANTHROPIC_API_ORIGIN &&
      url.pathname === "/v1/oauth/token"
    ) {
      return this.handleAnthropicTokenExchange(request);
    }
    if (
      request.method === "POST" &&
      url.origin === CHATGPT_ORIGIN &&
      url.pathname === "/api/accounts/deviceauth/usercode"
    ) {
      return this.handleDeviceUserCode(request);
    }
    if (
      request.method === "POST" &&
      url.origin === CHATGPT_ORIGIN &&
      url.pathname === "/api/accounts/deviceauth/token"
    ) {
      return this.handleDevicePoll(request);
    }
    if (
      request.method === "POST" &&
      url.origin === CHATGPT_ORIGIN &&
      url.pathname === "/oauth/token"
    ) {
      return this.handleDeviceTokenExchange(request);
    }

    throw new Error(
      `Unexpected OAuth provider request in test emulator: ${request.method} ${url.href}`,
    );
  };

  /**
   * Browser-facing HTTP handler for emulated provider tabs (authorization, code copy page,
   * and device-code verification). Safe to mount behind a test-only harness proxy.
   */
  async handleBrowserRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (
      request.method === "GET" &&
      url.origin === ANTHROPIC_AUTHORIZE_ORIGIN &&
      url.pathname === "/oauth/authorize"
    ) {
      return this.handleAnthropicAuthorizeGet(url);
    }
    if (
      request.method === "POST" &&
      url.origin === ANTHROPIC_AUTHORIZE_ORIGIN &&
      url.pathname === "/oauth/authorize/decision"
    ) {
      return this.handleAnthropicAuthorizeDecision(request);
    }
    if (
      request.method === "GET" &&
      url.origin === ANTHROPIC_API_ORIGIN &&
      url.pathname === "/oauth/code/callback"
    ) {
      return this.handleAnthropicCodeCallback(url);
    }
    if (
      request.method === "GET" &&
      url.origin === CHATGPT_ORIGIN &&
      url.pathname === "/codex/device"
    ) {
      return htmlResponse(renderDeviceCodePage({ accounts: CHATGPT_ACCOUNTS }));
    }
    if (
      request.method === "POST" &&
      url.origin === CHATGPT_ORIGIN &&
      url.pathname === "/codex/device/decision"
    ) {
      return this.handleDeviceDecision(request);
    }

    return new Response("Not found in OAuth test emulator", { status: 404 });
  }

  private handleAnthropicAuthorizeGet(url: URL): Response {
    const clientId = url.searchParams.get("client_id") ?? "";
    const responseType = url.searchParams.get("response_type") ?? "";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const codeChallenge = url.searchParams.get("code_challenge") ?? "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const scope = url.searchParams.get("scope") ?? "";

    if (
      clientId !== ANTHROPIC_CLIENT_ID ||
      responseType !== "code" ||
      (redirectUri !== ANTHROPIC_CODE_CALLBACK && redirectUri !== ANTHROPIC_LOOPBACK_CALLBACK) ||
      !codeChallenge ||
      codeChallengeMethod !== "S256" ||
      !state
    ) {
      return new Response("Invalid OAuth authorization parameters.", { status: 400 });
    }

    return htmlResponse(
      renderAnthropicAuthorizePage({
        clientId,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        state,
        scopes: scope.split(/\s+/).filter(Boolean),
        accounts: ANTHROPIC_ACCOUNTS,
      }),
    );
  }

  private async handleAnthropicAuthorizeDecision(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const decision = form.get("decision");
    if (decision !== "approve") {
      return htmlResponse(renderDeniedPage("Claude"));
    }

    const clientId = form.get("client_id") ?? "";
    const redirectUri = form.get("redirect_uri") ?? "";
    const codeChallenge = form.get("code_challenge") ?? "";
    const codeChallengeMethod = form.get("code_challenge_method") ?? "";
    const state = form.get("state") ?? "";
    const accountId = form.get("account_id") ?? "";
    const account =
      ANTHROPIC_ACCOUNTS.find((entry) => entry.id === accountId) ?? ANTHROPIC_ACCOUNTS[0]!;

    if (
      clientId !== ANTHROPIC_CLIENT_ID ||
      (redirectUri !== ANTHROPIC_CODE_CALLBACK && redirectUri !== ANTHROPIC_LOOPBACK_CALLBACK) ||
      !codeChallenge ||
      codeChallengeMethod !== "S256" ||
      !state
    ) {
      return new Response("Invalid OAuth decision parameters.", { status: 400 });
    }

    const code = `syn_code_${randomBytes(16).toString("base64url")}`;
    this.anthropicCodes.set(code, {
      code,
      state,
      clientId,
      redirectUri,
      codeChallenge,
      account,
      used: false,
      expiresAt: this.now() + this.codeTtlMs,
    });
    this.stats.anthropicCodesIssued += 1;

    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    target.searchParams.set("state", state);
    return new Response(null, {
      status: 303,
      headers: { location: target.toString(), "cache-control": "no-store" },
    });
  }

  private handleAnthropicCodeCallback(url: URL): Response {
    const code = url.searchParams.get("code") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const issued = this.anthropicCodes.get(code);
    if (!issued || issued.state !== state) {
      return new Response("Unknown synthetic authorization code.", { status: 400 });
    }
    return htmlResponse(
      renderAnthropicCodePage({
        codeValue: `${code}#${state}`,
        accountEmail: issued.account.email,
      }),
    );
  }

  private async handleAnthropicTokenExchange(request: Request): Promise<Response> {
    if (this.nextAnthropicTokenStatus !== null) {
      const status = this.nextAnthropicTokenStatus;
      this.nextAnthropicTokenStatus = null;
      this.stats.anthropicRejectedExchanges += 1;
      return Response.json({ error: "server_error" }, { status });
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const grantType = body?.grant_type;
    const clientId = body?.client_id;
    const code = body?.code;
    const state = body?.state;
    const redirectUri = body?.redirect_uri;
    const codeVerifier = body?.code_verifier;

    if (
      grantType !== "authorization_code" ||
      typeof clientId !== "string" ||
      typeof code !== "string" ||
      typeof state !== "string" ||
      typeof redirectUri !== "string" ||
      typeof codeVerifier !== "string"
    ) {
      this.stats.anthropicRejectedExchanges += 1;
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }

    const issued = this.anthropicCodes.get(code);
    const expectedChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    if (
      !issued ||
      issued.used ||
      this.now() > issued.expiresAt ||
      issued.clientId !== clientId ||
      issued.redirectUri !== redirectUri ||
      issued.state !== state ||
      issued.codeChallenge !== expectedChallenge
    ) {
      this.stats.anthropicRejectedExchanges += 1;
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    issued.used = true;
    this.stats.anthropicExchanges += 1;
    const suffix = randomBytes(12).toString("base64url");
    return Response.json({
      token_type: "Bearer",
      access_token: `syn_anthropic_access_${suffix}`,
      refresh_token: `syn_anthropic_refresh_${suffix}`,
      expires_in: 3600,
    });
  }

  private async handleDeviceUserCode(request: Request): Promise<Response> {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const clientId = body?.client_id;
    if (clientId !== CHATGPT_CLIENT_ID) {
      return Response.json({ error: { code: "invalid_client" } }, { status: 400 });
    }

    const deviceAuthId = `syn_dev_${randomBytes(12).toString("base64url")}`;
    const userCode = formatSyntheticUserCode();
    const session: DeviceCodeSession = {
      deviceAuthId,
      userCode,
      clientId,
      status: "pending",
      expiresAt: this.now() + this.codeTtlMs,
    };
    this.deviceById.set(deviceAuthId, session);
    this.deviceByUserCode.set(normalizeUserCode(userCode), session);
    this.stats.deviceCodesIssued += 1;

    return Response.json({
      device_auth_id: deviceAuthId,
      user_code: userCode,
      interval: this.devicePollIntervalSeconds,
    });
  }

  private async handleDeviceDecision(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const rawCode = form.get("user_code") ?? "";
    const normalized = normalizeUserCode(rawCode);
    const decision = form.get("decision");
    const accountId = form.get("account_id") ?? "";
    const account =
      CHATGPT_ACCOUNTS.find((entry) => entry.id === accountId) ?? CHATGPT_ACCOUNTS[0]!;

    const session = this.deviceByUserCode.get(normalized);
    if (!session || this.now() > session.expiresAt || session.status !== "pending") {
      return htmlResponse(
        renderDeviceCodePage({
          accounts: CHATGPT_ACCOUNTS,
          userCode: rawCode,
          error: "Code not found or already used. Check the code in Rakazo and try again.",
        }),
        400,
      );
    }

    if (decision !== "approve") {
      session.status = "denied";
      return htmlResponse(renderDeniedPage("ChatGPT"));
    }

    const authorizationCode = `syn_dev_code_${randomBytes(16).toString("base64url")}`;
    const codeVerifier = `syn_dev_verifier_${randomBytes(16).toString("base64url")}`;
    session.status = "approved";
    session.account = account;
    session.authorizationCode = authorizationCode;
    session.codeVerifier = codeVerifier;
    this.deviceGrants.set(authorizationCode, {
      code: authorizationCode,
      codeVerifier,
      clientId: session.clientId,
      account,
      used: false,
      expiresAt: this.now() + this.codeTtlMs,
    });
    return htmlResponse(renderDeviceApprovedPage(account.email));
  }

  private async handleDevicePoll(request: Request): Promise<Response> {
    this.stats.devicePolls += 1;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const deviceAuthId = typeof body?.device_auth_id === "string" ? body.device_auth_id : "";
    const userCode = typeof body?.user_code === "string" ? body.user_code : "";
    const session = this.deviceById.get(deviceAuthId);
    if (!session || normalizeUserCode(session.userCode) !== normalizeUserCode(userCode)) {
      return Response.json({ error: { code: "expired_token" } }, { status: 403 });
    }
    if (this.now() > session.expiresAt) {
      return Response.json({ error: { code: "expired_token" } }, { status: 403 });
    }
    if (session.status === "denied") {
      return Response.json({ error: { code: "access_denied" } }, { status: 403 });
    }
    if (session.status === "pending") {
      return Response.json(
        { error: { code: "deviceauth_authorization_pending" } },
        { status: 403 },
      );
    }
    if (session.status !== "approved" || !session.authorizationCode || !session.codeVerifier) {
      return Response.json({ error: { code: "expired_token" } }, { status: 403 });
    }

    session.status = "consumed";
    return Response.json({
      authorization_code: session.authorizationCode,
      code_verifier: session.codeVerifier,
    });
  }

  private async handleDeviceTokenExchange(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const grantType = form.get("grant_type");
    const clientId = form.get("client_id");
    const code = form.get("code") ?? "";
    const codeVerifier = form.get("code_verifier") ?? "";
    const redirectUri = form.get("redirect_uri");
    const grant = this.deviceGrants.get(code);

    if (
      grantType !== "authorization_code" ||
      clientId !== CHATGPT_CLIENT_ID ||
      redirectUri !== CHATGPT_DEVICE_REDIRECT_URI ||
      !grant ||
      grant.used ||
      this.now() > grant.expiresAt ||
      grant.codeVerifier !== codeVerifier
    ) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }

    grant.used = true;
    this.stats.deviceExchanges += 1;
    const suffix = randomBytes(12).toString("base64url");
    return Response.json({
      token_type: "Bearer",
      access_token: buildSyntheticChatGptJwt(grant.account),
      refresh_token: `syn_chatgpt_refresh_${suffix}`,
      expires_in: 3600,
    });
  }
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function normalizeUserCode(value: string): string {
  return value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

function formatSyntheticUserCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(9);
  const chars = Array.from(bytes, (byte) => alphabet[byte % alphabet.length]);
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

function buildSyntheticChatGptJwt(account: SyntheticOAuthAccount): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: account.id,
      email: account.email,
      "https://api.openai.com/profile": { email: account.email },
      "https://api.openai.com/auth": {
        chatgpt_account_id: account.id,
        chatgpt_plan_type: account.plan.toLowerCase(),
      },
    }),
  ).toString("base64url");
  return `${header}.${payload}.synthetic-test-signature`;
}
