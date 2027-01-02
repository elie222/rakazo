import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import { DESKTOP_SSO_RETURN_URL, EXACT_SIGN_IN_CALLBACK_URL } from "@rakazo/contracts";
import type * as Db from "@rakazo/db";
import { recordSecurityEvent, securityEventMetadata } from "@rakazo/db";
import { createLogger, createTestSink, getLogger, installLogger } from "@rakazo/logging";
import { memoryAdapter } from "better-auth/adapters/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Auth, AuthEnv } from "./index.js";
import { createAuth } from "./index.js";
import { isCurrentOidcAccount, oidcAccountSubject, oidcEmailVerified } from "./oidc.js";
import { encryptStoredOAuthTokens, openIdToken, sealIdToken } from "./token-storage.js";

const state = vi.hoisted(() => ({ db: {} as Record<string, Record<string, unknown>[]> }));
vi.mock("better-auth/adapters/prisma", () => ({ prismaAdapter: () => memoryAdapter(state.db) }));
vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof Db>()),
  bootstrapSessionSpace: vi.fn(),
  recordSecurityEvent: vi.fn(),
}));

const issuer = "https://identity.example.test";
const OTHER_ORIGIN = "https://other.example.test";
const origin = "https://rakazo.example.test";
const secret = "offline-test-secret-with-at-least-32-characters";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };
let auth: Auth;
let discoveryDown: boolean;
let discoveryCalls: string[];
/** Hides the default keys so a sign-in can only succeed through the configured document. */
let scopedKeysOnly: boolean;
/** Requests to the separate host, allowed only when explicitly configured. */
let otherOriginCalls: number;
let endSessionEndpoint: string | undefined;
let activeIssuer = issuer;
let sequence: number;
let cookies: string;
let sentCodes: string[];
let corruptSignature = false;
let omitIdToken = false;
let replayedIdToken: string | undefined;
let userInfoClaims: Record<string, unknown>;
/** Directory-made accounts by user id: the profile source the directory manages, or null when adopted. */
let directorySubjects: Map<string, string | null>;
/** Users the directory currently provisions. */
let provisionedUsers: Set<string>;
/** Users who have a workspace, which every first sign-in creates. */
let signedInUsers: Set<string>;
const codes = new Map<
  string,
  { challenge: string; nonce: string; claims: Record<string, unknown> }
>();

function json(body: unknown, status = 200) {
  return Response.json(body, { status });
}
function jwt(claims: Record<string, unknown>) {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-key" })).toString(
    "base64url",
  );
  const payload = Buffer.from(
    JSON.stringify({
      iss: activeIssuer,
      aud: "test-client",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
      ...claims,
    }),
  ).toString("base64url");
  const data = `${header}.${payload}`;
  return `${data}.${sign("RSA-SHA256", Buffer.from(corruptSignature ? `${data}tampered` : data), privateKey).toString("base64url")}`;
}

function setup(options: Partial<AuthEnv> = {}, hasMembership = true) {
  const prisma: Record<string, unknown> = {
    deploymentSettings: {
      findUnique: vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    spaceMember: {
      findFirst: vi.fn(async ({ where }: { where: { userId: string } }) =>
        hasMembership || signedInUsers.has(where.userId) ? { id: "existing-space" } : null,
      ),
      findMany: vi.fn(async () => []),
    },
    member: { findMany: vi.fn(async () => []) },
    messagingIdentity: { deleteMany: vi.fn(async () => ({})) },
    messagingLinkCode: { deleteMany: vi.fn(async () => ({})) },
    pageApp: { deleteMany: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({})) },
    oauthConsent: { deleteMany: vi.fn(async () => ({})) },
    oauthRefreshToken: { deleteMany: vi.fn(async () => ({})) },
    oauthAccessToken: { deleteMany: vi.fn(async () => ({})) },
    userDevice: { updateMany: vi.fn(async () => ({})) },
    passkey: { deleteMany: vi.fn(async () => ({})) },
    account: {
      deleteMany: vi.fn(async ({ where }: { where: { userId: string } }) => {
        const kept = rows("account").filter(
          (row) => row.userId !== where.userId || row.providerId === "credential",
        );
        state.db.account!.splice(0, state.db.account!.length, ...kept);
        return {};
      }),
    },
    organization: { deleteMany: vi.fn(async () => ({})) },
    scimSubject: {
      findUnique: vi.fn(async ({ where }: { where: { userId: string } }) =>
        directorySubjects.has(where.userId)
          ? { profileSourceId: directorySubjects.get(where.userId) }
          : null,
      ),
    },
    user: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) =>
          rows("user").find((row) => row.id === where.id) ?? null,
      ),
    },
    verification: {
      findFirst: vi.fn(
        async ({ where }: { where: { identifier: string } }) =>
          rows("verification").find((row) => row.identifier === where.identifier) ?? null,
      ),
    },
    scimUser: {
      findFirst: vi.fn(async ({ where }: { where: { userId: string } }) =>
        provisionedUsers.has(where.userId) ? { id: `scim-${where.userId}` } : null,
      ),
    },
  };
  prisma.$transaction = vi.fn(async (operations: (tx: unknown) => Promise<unknown>) =>
    operations(prisma),
  );
  auth = createAuth(prisma as never, {
    secret,
    baseURL: origin,
    webOrigin: origin,
    signupsEnabled: "true",
    signupAllowlist: undefined,
    email: {
      describe: () => ({
        id: "offline-email",
        contractVersion: "1",
        adapterVersion: "1",
        capabilities: { transactional: true },
      }),
      send: vi.fn(async (message) => {
        sentCodes.push(message.text);
      }),
    },
    oidc: {
      issuer,
      clientId: "test-client",
      clientSecret: "test-client-secret",
      name: "SSO",
      scopes: ["openid", "email", "profile"],
      allowSignupBypass: false,
    },
    ...options,
  });
}

/** Signs a stored session token the way the session cookie and `set-auth-token` do. */
function signedBearer(token: string) {
  if (token.includes(".")) return token;
  return `${token}.${createHmac("sha256", secret).update(token).digest("base64")}`;
}

async function request(
  path: string,
  body?: unknown,
  bearer?: string,
  overrides: Record<string, string | null> = {},
) {
  const headers = new Headers({
    origin,
    "content-type": "application/json",
    ...(cookies ? { cookie: cookies } : {}),
    ...(bearer ? { authorization: `Bearer ${signedBearer(bearer)}` } : {}),
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) headers.delete(key);
    else headers.set(key, value);
  }
  // Better Auth disables origin checks in tests; exercise production CSRF behavior here.
  const context = await auth.$context;
  context.skipOriginCheck = false;
  context.skipCSRFCheck = false;
  const response = await auth.handler(
    new Request(`${origin}/api/auth${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const cookieList = response.headers.getSetCookie();
  const jar = new Map(
    cookies
      .split("; ")
      .filter(Boolean)
      .map((item) => item.split("=") as [string, string]),
  );
  for (const cookie of cookieList) {
    const [key, value] = cookie.split(";")[0]!.split("=");
    if (key) jar.set(key, value ?? "");
  }
  cookies = [...jar].map(([key, value]) => `${key}=${value}`).join("; ");
  return response;
}

async function start(
  claims: Record<string, unknown> = {
    sub: "subject-1",
    email: "sso@example.test",
    email_verified: true,
    name: "SSO user",
  },
  link = false,
  callbackURL = `${origin}/app`,
  reauthenticate = false,
  additionalData: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const response = await request(
    link ? "/link-social" : "/sign-in/social",
    {
      provider: "oidc",
      callbackURL,
      errorCallbackURL: `${origin}/sign-in`,
      disableRedirect: true,
      additionalData: { ...additionalData, ...(reauthenticate ? { reauthenticate: true } : {}) },
    },
    undefined,
    headers,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const url = new URL(((await response.json()) as { url: string }).url);
  const code = `code-${++sequence}`;
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("prompt")).toBe(reauthenticate ? "login" : null);
  expect(url.searchParams.get("max_age")).toBe(reauthenticate ? "0" : null);
  codes.set(code, {
    challenge: url.searchParams.get("code_challenge")!,
    nonce: url.searchParams.get("nonce")!,
    claims: {
      ...(reauthenticate ? { auth_time: Math.floor(Date.now() / 1_000) } : {}),
      ...claims,
    },
  });
  return `/callback/oidc?state=${url.searchParams.get("state")}&code=${code}`;
}
async function signIn(claims?: Record<string, unknown>) {
  return request(await start(claims));
}
/** What the last sign-in event stores, after the filter that drops content-like keys. */
function storedSignInMetadata() {
  const event = vi
    .mocked(recordSecurityEvent)
    .mock.calls.map(([input]) => input)
    .findLast(({ type }) => type === "auth.sign_in");
  return securityEventMetadata(event?.metadata);
}
const rows = (model: string) => state.db[model] ?? [];

function expireOidcProofs() {
  for (const value of rows("verification")) {
    if (String(value.identifier).startsWith("oidc-reauth-")) value.expiresAt = new Date(0);
  }
}

beforeEach(() => {
  state.db = {
    user: [],
    session: [],
    account: [],
    verification: [],
    organization: [],
    member: [],
    invitation: [],
  };
  discoveryDown = false;
  discoveryCalls = [];
  scopedKeysOnly = false;
  otherOriginCalls = 0;
  endSessionEndpoint = undefined;
  activeIssuer = issuer;
  sequence = 0;
  cookies = "";
  sentCodes = [];
  corruptSignature = false;
  omitIdToken = false;
  replayedIdToken = undefined;
  userInfoClaims = { sub: "subject-1", email: "sso@example.test", email_verified: true };
  directorySubjects = new Map();
  provisionedUsers = new Set();
  signedInUsers = new Set();
  codes.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === OTHER_ORIGIN) otherOriginCalls += 1;
      else if (url.origin !== activeIssuer) throw new Error("Unexpected offline request");
      if (url.pathname === "/redirect/.well-known/openid-configuration") {
        const location = `${OTHER_ORIGIN}/openid-configuration`;
        // Real fetch follows a redirect unless the caller asks to handle it.
        if (init?.redirect !== "manual") return fetch(location, { ...init, redirect: undefined });
        return new Response(null, { status: 302, headers: { location } });
      }
      if (url.pathname.endsWith("openid-configuration")) {
        discoveryCalls.push(url.pathname);
        if (discoveryDown) return json({}, 503);
        const scoped = url.pathname.startsWith("/client/");
        return json({
          issuer: activeIssuer,
          authorization_endpoint: `${activeIssuer}/authorize`,
          token_endpoint: `${activeIssuer}/token`,
          userinfo_endpoint: `${activeIssuer}/userinfo`,
          end_session_endpoint: endSessionEndpoint,
          jwks_uri: scoped ? `${activeIssuer}/client/jwks` : `${activeIssuer}/jwks`,
          id_token_signing_alg_values_supported: ["RS256"],
        });
      }
      if (url.pathname === "/client/jwks") return json({ keys: [jwk] });
      if (url.pathname === "/userinfo") return json(userInfoClaims);
      if (url.pathname === "/jwks") return json({ keys: scopedKeysOnly ? [] : [jwk] });
      if (url.pathname === "/token") {
        const body = new URLSearchParams(String(init?.body));
        const code = body.get("code")!;
        const value = codes.get(code);
        codes.delete(code);
        const challenge = createHash("sha256")
          .update(body.get("code_verifier") ?? "")
          .digest("base64url");
        if (!value || value.challenge !== challenge) return json({ error: "invalid_grant" }, 400);
        return json({
          access_token: "fake-access-token",
          token_type: "Bearer",
          expires_in: 300,
          ...(omitIdToken
            ? {}
            : { id_token: replayedIdToken ?? jwt({ ...value.claims, nonce: value.nonce }) }),
        });
      }
      throw new Error("Unexpected OIDC route");
    }),
  );
});
afterEach(() => {
  auth?.disposeOidcDiscovery();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("refuses implicit Google linking even when a third-party mailbox claim is verified", async () => {
  setup({
    social: {
      providers: [
        {
          id: "google",
          name: "Google",
          clientId: "offline-client",
          clientSecret: "offline-secret",
        },
      ],
    },
  });
  expect(
    (
      await request("/sign-up/email", {
        email: "mailbox@example.test",
        password: "test-password-123",
        name: "Local",
      })
    ).status,
  ).toBe(200);
  rows("user")[0]!.emailVerified = true;
  cookies = "";
  state.db.session = [];
  const context = await auth.$context;
  const provider = context.socialProviders.find((item) => item.id === "google")!;
  // Keep the real sign-in/link policy; replace only the provider network boundary.
  provider.idToken = { verify: async () => true };
  provider.getUserInfo = async () => ({
    user: {
      email: "mailbox@example.test",
      emailVerified: true,
      name: "Former owner",
    },
    data: { sub: "former-mailbox-owner", email: "mailbox@example.test", email_verified: true },
  });
  const response = await request("/sign-in/social", {
    provider: "google",
    idToken: { token: "offline-token" },
    callbackURL: `${origin}/app`,
  });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ message: "Browser sign-in required" });
  expect(rows("user")).toHaveLength(1);
  expect(rows("account")).toHaveLength(1);
  expect(rows("account")[0]?.providerId).toBe("credential");
  expect(rows("session")).toHaveLength(0);
});

describe("oidcEmailVerified", () => {
  it.each([true, "true", "TRUE"])("accepts email_verified %j", (claim) => {
    expect(oidcEmailVerified({ email_verified: claim })).toBe(true);
  });
  it.each([false, "false", undefined, "yes", 1, " true"])("refuses email_verified %j", (claim) => {
    expect(oidcEmailVerified({ email_verified: claim })).toBe(false);
  });
  it("reads the configured claim only when email_verified is absent", () => {
    expect(oidcEmailVerified({ domain_verified: true })).toBe(false);
    expect(oidcEmailVerified({ domain_verified: "true" }, "domain_verified")).toBe(true);
    expect(oidcEmailVerified({ domain_verified: false }, "domain_verified")).toBe(false);
    expect(
      oidcEmailVerified({ email_verified: false, domain_verified: true }, "domain_verified"),
    ).toBe(false);
  });
});

describe("OIDC callbacks", () => {
  it("verifies the ID token with keys from the configured discovery document", async () => {
    const scoped = "/client/.well-known/openid-configuration";
    setup({
      oidc: {
        issuer,
        clientId: "test-client",
        clientSecret: "test-client-secret",
        name: "SSO",
        scopes: ["openid", "email", "profile"],
        allowSignupBypass: false,
        discoveryUrl: `${OTHER_ORIGIN}${scoped}`,
      },
    });
    // The default key set is empty, so only the configured document's keys can sign this in.
    scopedKeysOnly = true;
    expect((await request(await start())).headers.get("location")).toBe(`${origin}/app`);
    expect(otherOriginCalls).toBeGreaterThan(0);
    expect(discoveryCalls.every((path) => path === scoped)).toBe(true);
  });
  it("refuses a discovery document that redirects to another origin", async () => {
    setup({
      oidc: {
        issuer,
        clientId: "test-client",
        clientSecret: "test-client-secret",
        name: "SSO",
        scopes: ["openid", "email", "profile"],
        allowSignupBypass: false,
        discoveryUrl: `${issuer}/redirect/.well-known/openid-configuration`,
      },
    });
    expect(
      (await request("/sign-in/social", { provider: "oidc", callbackURL: `${origin}/app` })).status,
    ).toBe(503);
    expect(auth.ssoAvailability()).toBe("unavailable");
    expect(otherOriginCalls).toBe(0);
  });
  it.each(["ios", "android"])(
    "keeps the originating %s platform through the browser callback",
    async (surface) => {
      setup();
      const callback = await start(
        undefined,
        false,
        "rakazo://sign-in",
        false,
        {
          serverContext: { signupAttribution: { surface: "desktop" } },
        },
        { "x-rakazo-signup-surface": surface },
      );
      // The callback's browser has an unrelated web attribution cookie and no native header.
      cookies += `; rakazo_signup_attribution=${encodeURIComponent(JSON.stringify({ surface: "web", utmSource: "unrelated" }))}`;
      const returned = await request(callback);
      expect(new URL(returned.headers.get("location")!).protocol).toBe("rakazo:");
      expect(rows("user")[0]).toMatchObject({ signupSurface: surface });
      expect(rows("user")[0]?.signupUtmSource).toBeUndefined();
    },
  );
  it.each([
    [{ email_verified: "true" }, undefined],
    [{ domain_verified: true }, "domain_verified"],
  ] as const)(
    "links a password account when the provider proves the email %j",
    async (claims, emailVerifiedClaim) => {
      setup({
        oidc: {
          issuer,
          clientId: "test-client",
          clientSecret: "test-client-secret",
          name: "SSO",
          scopes: ["openid", "email", "profile"],
          allowSignupBypass: false,
          emailVerifiedClaim,
        },
      });
      await request("/sign-up/email", {
        email: "sso@example.test",
        password: "test-password-123",
        name: "Local",
      });
      rows("user")[0]!.emailVerified = true;
      const response = await request(
        await start(
          { sub: "subject-1", email: "sso@example.test", name: "SSO user", ...claims },
          true,
        ),
      );
      expect(response.headers.get("location")).toBe(`${origin}/app`);
      expect(rows("account").some((account) => account.providerId === "oidc")).toBe(true);
    },
  );
  it.each([true, false, undefined])(
    "preserves email_verified=%s through the real callback",
    async (verified) => {
      const enrollMember = vi.fn();
      setup({ enrollMember }, false);
      const response = await signIn({
        sub: "subject-1",
        email: "sso@example.test",
        ...(verified === undefined ? {} : { email_verified: verified }),
      });
      expect(response.headers.get("location")).toBe(`${origin}/app`);
      expect(rows("user")).toHaveLength(1);
      expect(rows("user")[0]?.emailVerified).toBe(verified === true);
      expect(enrollMember).toHaveBeenCalledTimes(verified === true ? 1 : 0);
      if (verified)
        expect(enrollMember).toHaveBeenCalledWith({
          userId: rows("user")[0]?.id,
          email: "sso@example.test",
          source: "oidc",
        });
      expect(rows("account")).toHaveLength(1);
    },
  );
  it.each([false, undefined])(
    "downgrades a previously verified OIDC email when the claim becomes %s",
    async (verified) => {
      setup();
      await signIn();
      await signIn({ sub: "subject-1", email: "sso@example.test", email_verified: verified });
      expect(rows("user")[0]?.emailVerified).toBe(false);
    },
  );
  it("rejects a changed provider email that collides with another account", async () => {
    setup();
    await signIn();
    cookies = "";
    await request("/sign-up/email", {
      email: "local@example.test",
      password: "test-password-123",
      name: "Local",
    });
    cookies = "";
    const response = await signIn({
      sub: "subject-1",
      email: "local@example.test",
      email_verified: true,
    });
    expect(response.headers.get("location")).toContain("error=account_not_linked");
    expect(rows("account")).toHaveLength(2);
  });
  it.each([true, false, undefined])(
    "refuses email collisions without any link (verified=%s)",
    async (verified) => {
      setup();
      const local = await request("/sign-up/email", {
        email: "sso@example.test",
        password: "test-password-123",
        name: "Local",
      });
      expect(local.status).toBe(200);
      cookies = "";
      const response = await signIn({
        sub: "different-subject",
        email: "sso@example.test",
        email_verified: verified,
      });
      expect(response.headers.get("location")).toContain("error=account_not_linked");
      expect(rows("user")).toHaveLength(1);
      expect(rows("account")).toHaveLength(1);
      expect(rows("account")[0]?.providerId).toBe("credential");
    },
  );
  it("stores provider tokens encrypted and still reads them", async () => {
    setup();
    await signIn();
    const stored = () => rows("account").find((account) => account.providerId === "oidc")!;
    const first = { ...stored() };
    expect(first.accessToken).toEqual(expect.any(String));
    expect(first.accessToken).not.toBe("fake-access-token");
    expect(String(first.idToken)).not.toContain(".");
    expect(await openIdToken(secret, String(first.idToken))).toMatch(/^ey/);
    expect(await (await request("/account-security")).json()).toMatchObject({ ssoLinked: true });
    const tokens = await request("/get-access-token", { accountId: String(first.id) });
    expect(tokens.status, await tokens.clone().text()).toBe(200);
    expect(await tokens.json()).toMatchObject({
      accessToken: "fake-access-token",
      idToken: await openIdToken(secret, String(first.idToken)),
    });
    cookies = "";
    const again = await signIn();
    expect(again.headers.get("location")).toBe(`${origin}/app`);
    expect(String(stored().idToken)).not.toContain(".");
    expect(await openIdToken(secret, String(stored().idToken))).toMatch(/^ey/);
    expect(await (await request("/account-security")).json()).toMatchObject({ ssoLinked: true });
  });
  describe("signing out at the provider", () => {
    const signOut = async () => {
      const response = await request("/sign-out", {
        disableRedirect: true,
        callbackURL: `${origin}/landing`,
        state: "client-state",
      });
      expect(response.status, await response.clone().text()).toBe(200);
      expect(rows("session")).toHaveLength(0);
      return ((await response.json()) as { url?: string }).url;
    };

    it("returns the discovered logout page with only the opened ID token", async () => {
      endSessionEndpoint = `${issuer}/logout`;
      setup();
      await signIn();
      const stored = String(rows("account")[0]!.idToken);
      const url = new URL((await signOut())!);
      expect(url.origin + url.pathname).toBe(endSessionEndpoint);
      expect([...url.searchParams]).toEqual([["id_token_hint", await openIdToken(secret, stored)]]);
    });

    it.each([undefined, "http://identity.example.test/logout"])(
      "signs out of Rakazo alone when the provider lists %s",
      async (endpoint) => {
        endSessionEndpoint = endpoint;
        setup();
        await signIn();
        expect(await signOut()).toBeUndefined();
      },
    );

    it("never sends a token from an earlier issuer", async () => {
      endSessionEndpoint = `${issuer}/logout`;
      setup();
      await signIn();
      rows("account")[0]!.idToken = jwt({
        iss: "https://old-identity.example.test",
        sub: "subject-1",
      });
      expect(await signOut()).toBeUndefined();
    });

    it("does not wait for a provider that is not answering", async () => {
      setup();
      await signIn();
      // A restarted API whose discovery request hangs.
      auth.disposeOidcDiscovery();
      vi.stubGlobal("fetch", () => new Promise(() => undefined));
      setup();
      expect(await signOut()).toBeUndefined();
      // Still in flight: sign-out answered before discovery gave up.
      expect(auth.ssoAvailability()).toBe("checking");
    });
  });
  it("keeps accounts stored before token encryption working, then encrypts them", async () => {
    setup();
    await signIn();
    const account = rows("account").find((row) => row.providerId === "oidc")!;
    const idToken = jwt({ sub: "subject-1", email: "sso@example.test" });
    Object.assign(account, {
      accessToken: "legacy-access-token",
      refreshToken: "legacy-refresh-token",
      idToken,
    });
    expect(await (await request("/account-security")).json()).toMatchObject({ ssoLinked: true });
    const prisma = {
      account: {
        findMany: vi.fn(async () => rows("account").map((row) => ({ ...row }))),
        updateMany: vi.fn(
          async ({ where, data }: { where: Record<string, unknown>; data: object }) => {
            const row = rows("account").find((item) =>
              Object.entries(where).every(([key, value]) => (item[key] ?? null) === value),
            );
            if (row) Object.assign(row, data);
            return { count: row ? 1 : 0 };
          },
        ),
      },
    };
    expect(await encryptStoredOAuthTokens(prisma as never, secret)).toBe(1);
    expect(account.accessToken).not.toBe("legacy-access-token");
    expect(account.refreshToken).not.toBe("legacy-refresh-token");
    expect(await openIdToken(secret, String(account.idToken))).toBe(idToken);
    expect(await (await request("/account-security")).json()).toMatchObject({ ssoLinked: true });
    expect(await encryptStoredOAuthTokens(prisma as never, secret)).toBe(0);

    // A sign-in that refreshes the row after the upgrade read it must win.
    account.accessToken = "legacy-access-token";
    prisma.account.findMany.mockImplementationOnce(async () => {
      const read = rows("account").map((row) => ({ ...row }));
      account.accessToken = "refreshed-access-token";
      return read;
    });
    expect(await encryptStoredOAuthTokens(prisma as never, secret)).toBe(0);
    expect(account.accessToken).toBe("refreshed-access-token");
  });
  it("stores a digest of the deletion code and accepts a legacy email token", async () => {
    setup();
    await signIn();
    await request("/request-account-deletion", {});
    const code = sentCodes.at(-1)!.match(/\b\d{6}\b/)![0];
    const stored = rows("verification").find((row) =>
      String(row.identifier).startsWith("delete-code-"),
    );
    expect(stored?.value).toBe(
      `${rows("user")[0]!.id}:${createHash("sha256").update(code).digest("hex")}:0`,
    );
    rows("verification").push({
      id: "legacy-deletion-code",
      identifier: "delete-account-legacy-code",
      value: rows("user")[0]!.id,
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const deleted = await request("/delete-user", { token: "legacy-code" });
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    expect(rows("user")).toHaveLength(0);
  });
  it("does not reuse identities after changing the configured issuer", async () => {
    setup();
    await signIn();
    auth.disposeOidcDiscovery();
    cookies = "";
    activeIssuer = "https://other-identity.example.test";
    setup({
      oidc: {
        issuer: activeIssuer,
        clientId: "test-client",
        clientSecret: "fake-secret",
        name: "SSO",
        scopes: [],
        allowSignupBypass: false,
      },
    });
    expect((await signIn()).headers.get("location")).toContain("error=account_not_linked");
    expect(rows("user")).toHaveLength(1);
    expect(rows("account")).toHaveLength(1);
  });
  it("links only through an authenticated link flow from a verified account", async () => {
    setup();
    expect(
      (await request("/link-social", { provider: "oidc", callbackURL: `${origin}/app` })).status,
    ).toBe(401);
    await request("/sign-up/email", {
      email: "sso@example.test",
      password: "test-password-123",
      name: "Local",
    });
    const unverified = await request(await start(undefined, true));
    expect(unverified.headers.get("location")).toContain("error=unable_to_link_account");
    rows("user")[0]!.emailVerified = true;
    const response = await request(await start(undefined, true));
    expect(response.headers.get("location")).toBe(`${origin}/app`);
    expect(rows("account")).toHaveLength(2);
    expect(new Set(rows("account").map((account) => account.userId)).size).toBe(1);
  });
  it("offers linking after issuer replacement, retains old links, and preserves linking safety", async () => {
    setup();
    await request("/sign-up/email", {
      email: "sso@example.test",
      password: "test-password-123",
      name: "Local",
    });
    rows("user")[0]!.emailVerified = true;
    await request(await start(undefined, true));
    expect(await (await request("/account-security")).json()).toMatchObject({ ssoLinked: true });
    const oldAccountId = rows("account").find(
      (account) => account.providerId === "oidc",
    )!.accountId;
    auth.disposeOidcDiscovery();
    activeIssuer = "https://replacement.example.test";
    setup({
      oidc: {
        issuer: activeIssuer,
        clientId: "test-client",
        clientSecret: "test-client-secret",
        name: "Replacement",
        scopes: ["openid"],
        allowSignupBypass: false,
      },
    });
    expect(await (await request("/account-security")).json()).toMatchObject({ ssoLinked: false });
    const rejected = await request(
      await start({ sub: "subject-1", email: "sso@example.test", email_verified: false }, true),
    );
    expect(rejected.headers.get("location")).toContain("error=unable_to_link_account");
    expect(await (await request("/account-security")).json()).toMatchObject({ ssoLinked: false });
    const mismatch = await request(
      await start(
        { sub: "subject-1", email: "different@example.test", email_verified: true },
        true,
      ),
    );
    expect(mismatch.headers.get("location")).toContain("error=");
    const linked = await request(await start(undefined, true));
    expect(linked.headers.get("location")).toBe(`${origin}/app`);
    expect(await (await request("/account-security")).json()).toMatchObject({ ssoLinked: true });
    expect(rows("account").filter((account) => account.providerId === "oidc")).toHaveLength(2);
    expect(rows("account").some((account) => account.accountId === oldAccountId)).toBe(true);
    expect(new Set(rows("account").map((account) => account.userId)).size).toBe(1);
  });
  it.each([false, undefined])("refuses unverified explicit linking (%s)", async (verified) => {
    setup();
    await request("/sign-up/email", {
      email: "sso@example.test",
      password: "test-password-123",
      name: "Local",
    });
    const response = await request(
      await start({ sub: "subject-1", email: "sso@example.test", email_verified: verified }, true),
    );
    expect(response.headers.get("location")).toContain("error=unable_to_link_account");
    expect(rows("account")).toHaveLength(1);
  });
  it("refuses a link to an unverified account finished in another browser", async () => {
    setup();
    await request("/sign-up/email", {
      email: "sso@example.test",
      password: "test-password-123",
      name: "Squatter",
    });
    const callback = await start(undefined, true);
    const authorize = `${issuer}/authorize?state=${new URL(`${origin}${callback}`).searchParams.get("state")}`;
    cookies = "";
    await request(
      `/expo-authorization-proxy?${new URLSearchParams({ authorizationURL: authorize })}`,
    );
    const response = await request(callback);
    expect(response.headers.get("location")).toContain("error=unable_to_link_account");
    expect(rows("account").filter((account) => account.providerId === "oidc")).toHaveLength(0);
  });
  it("links an unverified account from its own browser when nothing can verify it", async () => {
    setup({ email: undefined });
    await request("/sign-up/email", {
      email: "sso@example.test",
      password: "test-password-123",
      name: "Local",
    });
    const session = cookies;
    const planted = await start(undefined, true);
    const authorize = `${issuer}/authorize?state=${new URL(`${origin}${planted}`).searchParams.get("state")}`;
    cookies = "";
    await request(
      `/expo-authorization-proxy?${new URLSearchParams({ authorizationURL: authorize })}`,
    );
    expect((await request(planted)).headers.get("location")).toContain(
      "error=unable_to_link_account",
    );
    cookies = session;
    expect((await request(await start(undefined, true))).headers.get("location")).toBe(
      `${origin}/app`,
    );
    expect(rows("account").filter((account) => account.providerId === "oidc")).toHaveLength(1);
  });
  it("links a verified account from the native browser", async () => {
    setup();
    await request("/sign-up/email", {
      email: "sso@example.test",
      password: "test-password-123",
      name: "Local",
    });
    rows("user")[0]!.emailVerified = true;
    const callback = await start(undefined, true, "rakazo://account");
    const authorize = `${issuer}/authorize?state=${new URL(`${origin}${callback}`).searchParams.get("state")}`;
    cookies = "";
    await request(
      `/expo-authorization-proxy?${new URLSearchParams({ authorizationURL: authorize })}`,
    );
    expect(new URL((await request(callback)).headers.get("location")!).protocol).toBe("rakazo:");
    expect(rows("account").filter((account) => account.providerId === "oidc")).toHaveLength(1);
  });
  it("drops an unverified account's SSO links when its mailbox owner resets the password", async () => {
    setup();
    const squatter = { sub: "subject-1", email: "sso@example.test", email_verified: false };
    await signIn(squatter);
    cookies = "";
    await request("/request-password-reset", {
      email: "sso@example.test",
      redirectTo: `${origin}/reset`,
    });
    const token = sentCodes.at(-1)!.match(/reset-password\/([^?\s]+)/)![1]!;
    expect(
      (await request("/reset-password", { newPassword: "owner-password-123", token })).status,
    ).toBe(200);
    expect(rows("account").map((account) => account.providerId)).toEqual(["credential"]);
    expect((await signIn(squatter)).headers.get("location")).toContain("error=account_not_linked");
  });
  it("keeps the stored email when an unverified claim names a new one", async () => {
    setup();
    await signIn();
    cookies = "";
    await signIn({ sub: "subject-1", email: "other@example.test", email_verified: false });
    expect(rows("user")[0]).toMatchObject({ email: "sso@example.test", emailVerified: false });
    cookies = "";
    const owner = await request("/sign-up/email", {
      email: "other@example.test",
      password: "owner-password-123",
      name: "Owner",
    });
    expect(owner.status).toBe(200);
  });
  it("hands a challenge-free mobile callback to Expo with a valid bearer session", async () => {
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));
    try {
      setup();
      const callback = await start(undefined, false, "rakazo://sign-in");
      const authorize = `${issuer}/authorize?state=${new URL(`${origin}${callback}`).searchParams.get("state")}`;
      const proxy = await request(
        `/expo-authorization-proxy?${new URLSearchParams({ authorizationURL: authorize })}`,
      );
      expect(proxy.headers.get("location")).toBe(authorize);
      const returned = await request(callback);
      const destination = new URL(returned.headers.get("location")!);
      expect(destination.protocol).toBe("rakazo:");
      const signed = destination.searchParams
        .get("cookie")!
        .match(/(?:__Secure-)?better-auth\.session_token=([^;]+)/)![1]!;
      cookies = "";
      const session = await request("/get-session", undefined, decodeURIComponent(signed));
      expect(session.status).toBe(200);
      expect(await session.json()).toMatchObject({ user: { email: "sso@example.test" } });
      expect(
        sink.events.some(
          (event) =>
            event.message === "auth.mobile_sso.legacy_cookie_fallback" && event.host === "sign-in",
        ),
      ).toBe(true);
    } finally {
      installLogger(previous);
    }
  });
  it("logs warnings when an app SSO redirect omits a code or an exchange fails verification", async () => {
    const previous = getLogger();
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));
    try {
      setup();
      const desktopCallback = await start(undefined, false, DESKTOP_SSO_RETURN_URL);
      const desktopReturned = new URL((await request(desktopCallback)).headers.get("location")!);
      expect(desktopReturned.searchParams.has("code")).toBe(false);
      expect(desktopReturned.searchParams.has("cookie")).toBe(false);
      expect(
        sink.events.some(
          (event) =>
            event.level === "warn" &&
            event.message === "auth.app_sso.missing_code" &&
            event.hasChallenge === false &&
            event.hasSession === true,
        ),
      ).toBe(true);

      cookies = "";
      const started = await request("/exact-sign-in/start", {});
      const { challenge } = (await started.json()) as { challenge: string };
      const mobileCallback = await start(
        undefined,
        false,
        `rakazo://sign-in?${new URLSearchParams({ challenge })}`,
      );
      const mobileReturned = new URL((await request(mobileCallback)).headers.get("location")!);
      const rejected = await request("/exact-sign-in/exchange", {
        code: mobileReturned.searchParams.get("code"),
        verifier: "wrong-verifier",
      });
      expect(rejected.status).toBe(400);
      expect(
        sink.events.some(
          (event) =>
            event.level === "warn" &&
            event.message === "auth.sign_in_code.rejected" &&
            event.reason === "challenge_mismatch",
        ),
      ).toBe(true);
    } finally {
      installLogger(previous);
    }
  });
  describe("Exact alpha sign-in", () => {
    const verifier = "exact-verifier-with-enough-entropy-for-the-test";
    const challenge = createHash("sha256").update(verifier).digest("base64url");

    async function exactReturn() {
      setup();
      const callback = await start(
        undefined,
        false,
        `${EXACT_SIGN_IN_CALLBACK_URL}?${new URLSearchParams({ attempt: "a1", challenge })}`,
      );
      const returned = new URL((await request(callback)).headers.get("location")!);
      cookies = "";
      return returned;
    }
    const exchange = (code: string | null, proof = verifier) =>
      request("/exact-sign-in/exchange", { code, verifier: proof });

    it("returns only an attempt and a code, which its verifier exchanges once", async () => {
      const returned = await exactReturn();
      expect(returned.protocol).toBe("rakazo-exact:");
      expect([...returned.searchParams.keys()].sort()).toEqual(["attempt", "code"]);
      expect(returned.searchParams.get("attempt")).toBe("a1");
      const code = returned.searchParams.get("code");
      const first = await exchange(code);
      expect(first.status).toBe(200);
      const { token } = (await first.json()) as { token: string };
      const session = await request("/get-session", undefined, token);
      expect(await session.json()).toMatchObject({ user: { email: "sso@example.test" } });
      expect((await exchange(code)).status).toBe(400);
    });
    it("keeps fresh identity proof when Exact exchanges a Vault confirmation code", async () => {
      setup();
      await signIn();
      const original = String(rows("session")[0]!.token);
      cookies = "";
      const callback = await start(
        undefined,
        false,
        `rakazo-exact://vault-confirm?${new URLSearchParams({ attempt: "a1", challenge })}`,
        true,
        {},
        { authorization: `Bearer ${signedBearer(original)}`, "x-skip-oauth-proxy": "true" },
      );
      const destination = new URL((await request(callback)).headers.get("location")!);
      expect(destination.host).toBe("vault-confirm");
      cookies = "";
      const exchanged = await exchange(destination.searchParams.get("code"));
      expect(exchanged.status).toBe(200);
      const { token } = (await exchanged.json()) as { token: string };
      expect(await (await request("/account-security", undefined, token)).json()).toMatchObject({
        freshOidcAuth: true,
      });
    });

    it("refuses a wrong verifier and spends the code", async () => {
      const code = (await exactReturn()).searchParams.get("code");
      expect((await exchange(code, "someone-elses-verifier")).status).toBe(400);
      expect((await exchange(code)).status).toBe(400);
    });
    it("refuses an expired code", async () => {
      const code = (await exactReturn()).searchParams.get("code");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
      expect((await exchange(code)).status).toBe(400);
    });
  });
  describe("Desktop single sign-on return", () => {
    const verifier = "desktop-verifier-with-enough-entropy-for-the-test";
    const challenge = createHash("sha256").update(verifier).digest("base64url");

    async function desktopReturn() {
      setup();
      const callback = await start(
        undefined,
        false,
        `${DESKTOP_SSO_RETURN_URL}?${new URLSearchParams({ nonce: "n1", returnTo: `${origin}/app`, challenge })}`,
      );
      const returned = new URL((await request(callback)).headers.get("location")!);
      cookies = "";
      return returned;
    }

    it("returns the attempt and a code in place of the session cookie, which the verifier exchanges", async () => {
      const returned = await desktopReturn();
      expect(returned.protocol).toBe("rakazo:");
      expect(returned.host).toBe("sso");
      expect([...returned.searchParams.keys()].sort()).toEqual(["code", "nonce", "returnTo"]);
      expect(returned.searchParams.get("returnTo")).toBe(`${origin}/app`);
      const exchanged = await request("/exact-sign-in/exchange", {
        code: returned.searchParams.get("code"),
        verifier,
      });
      expect(exchanged.status).toBe(200);
      const { token, setCookies } = (await exchanged.json()) as {
        token: string;
        setCookies: string[];
      };
      // Every cookie the sign-in set, so the app remembers the account as the server meant it to.
      expect(
        setCookies.some((cookie) => /^(?:__Secure-)?better-auth\.session_token=/.test(cookie)),
      ).toBe(true);
      expect(setCookies.some((cookie) => cookie.includes("_account-"))).toBe(true);
      const session = await request("/get-session", undefined, token);
      expect(await session.json()).toMatchObject({ user: { email: "sso@example.test" } });
    });
    it("refuses a wrong verifier, so a return meant for the app signs nobody else in", async () => {
      const code = (await desktopReturn()).searchParams.get("code");
      const exchanged = await request("/exact-sign-in/exchange", {
        code,
        verifier: "someone-elses-verifier",
      });
      expect(exchanged.status).toBe(400);
    });
  });
  describe("Mobile single sign-on return", () => {
    it("returns a code in place of the session cookie, which only the started verifier redeems once", async () => {
      setup();
      const started = await request("/exact-sign-in/start", {});
      expect(started.status).toBe(200);
      const { verifier, challenge } = (await started.json()) as Record<string, string>;
      const callback = await start(
        undefined,
        false,
        `rakazo://sign-in?${new URLSearchParams({ challenge: challenge! })}`,
      );
      const returned = new URL((await request(callback)).headers.get("location")!);
      cookies = "";
      expect(`${returned.protocol}//${returned.host}`).toBe("rakazo://sign-in");
      expect([...returned.searchParams.keys()]).toEqual(["code"]);
      const code = returned.searchParams.get("code");
      const exchange = (proof: string) =>
        request("/exact-sign-in/exchange", { code, verifier: proof });
      expect((await exchange("someone-elses-verifier")).status).toBe(400);
      // The wrong verifier spent the code, so a fresh sign-in shows the right one redeems once.
      const again = await start(
        undefined,
        false,
        `rakazo://sign-in?${new URLSearchParams({ challenge: challenge! })}`,
      );
      const second = new URL((await request(again)).headers.get("location")!).searchParams.get(
        "code",
      );
      cookies = "";
      const redeem = () => request("/exact-sign-in/exchange", { code: second, verifier });
      const first = await redeem();
      expect(first.status).toBe(200);
      const { token } = (await first.json()) as { token: string };
      const session = await request("/get-session", undefined, token);
      expect(await session.json()).toMatchObject({ user: { email: "sso@example.test" } });
      expect((await redeem()).status).toBe(400);
    });
  });
  it.each([
    "https://attacker.example.test/authorize",
    `${issuer}/elsewhere`,
    "https://identity.example.test.attacker.example.test/authorize",
  ])(
    "only lets the native proxy redirect to the SSO authorization endpoint (%s)",
    async (target) => {
      setup();
      const response = await request(
        `/expo-authorization-proxy?${new URLSearchParams({ authorizationURL: `${target}?state=planted` })}`,
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
      expect(cookies).not.toContain("state=");
    },
  );
  it("closes the native proxy without SSO", async () => {
    setup({ oidc: undefined });
    const response = await request(
      `/expo-authorization-proxy?${new URLSearchParams({ authorizationURL: "https://attacker.example.test/x?state=planted" })}`,
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });
  it("enforces the allowlist before inserting a user", async () => {
    setup({ signupAllowlist: "allowed@example.test" });
    expect((await signIn()).headers.get("location")).toContain("error=EMAIL_NOT_ALLOWED");
    expect(rows("user")).toHaveLength(0);
    expect(rows("account")).toHaveLength(0);
  });
  it("rejects new disposable identities even with a verified provider email", async () => {
    setup({ blockDisposableEmails: true });
    const response = await signIn({
      sub: "subject-1",
      email: "signup@mailinator.com",
      email_verified: true,
    });
    expect(response.headers.get("location")).toContain("error=EMAIL_NOT_ALLOWED");
    expect(rows("user")).toHaveLength(0);
  });
  it("names the provider in the sign-in event", async () => {
    setup();
    await signIn();
    expect(storedSignInMetadata()).toEqual({ via: "/callback/:id", providerId: "oidc" });
  });
  it("admits allowlisted verified identities", async () => {
    setup({ signupAllowlist: "sso@example.test" });
    expect((await signIn()).headers.get("location")).toBe(`${origin}/app`);
  });
  it("redirects an unprovisioned identity when registration closes", async () => {
    setup();
    expect((await signIn()).headers.get("location")).toBe(`${origin}/app`);
    auth.disposeOidcDiscovery();
    setup({ signupsEnabled: "false" }, false);
    const response = await signIn();
    expect(response.headers.get("location")).toContain(
      `${origin}/sign-in?error=REGISTRATION_CLOSED`,
    );
  });
  it("never upgrades an unverified allowlisted identity", async () => {
    setup({ signupAllowlist: "sso@example.test" });
    expect(
      (
        await signIn({ sub: "subject-1", email: "sso@example.test", email_verified: false })
      ).headers.get("location"),
    ).toContain("error=EMAIL_VERIFICATION_REQUIRED");
    expect(rows("user")).toHaveLength(0);
  });
  it("bypasses the allowlist only with opt-in", async () => {
    setup({
      signupAllowlist: "allowed@example.test",
      oidc: {
        issuer,
        clientId: "test-client",
        clientSecret: "fake-secret",
        name: "SSO",
        scopes: [],
        allowSignupBypass: true,
      },
    });
    expect((await signIn()).headers.get("location")).toBe(`${origin}/app`);
  });
  it.each([false, true])("closed registration stays closed with bypass=%s", async (bypass) => {
    setup({
      signupsEnabled: "false",
      oidc: {
        issuer,
        clientId: "test-client",
        clientSecret: "fake-secret",
        name: "SSO",
        scopes: [],
        allowSignupBypass: bypass,
      },
    });
    expect((await signIn()).headers.get("location")).toContain("error=REGISTRATION_CLOSED");
    expect(rows("user")).toHaveLength(0);
  });
  it("rejects state replay", async () => {
    setup();
    const callback = await start();
    expect((await request(callback)).headers.get("location")).toBe(`${origin}/app`);
    expect((await request(callback)).headers.get("location")).toContain("error=");
    expect(rows("session")).toHaveLength(1);
  });
  it("rejects a code issued to a different PKCE challenge", async () => {
    setup();
    const callback = await start();
    const value = codes.get("code-1")!;
    value.challenge = "wrong-challenge";
    expect((await request(callback)).headers.get("location")).toContain("error=invalid_code");
    expect(rows("user")).toHaveLength(0);
  });
  it("rejects a token with an invalid nonce", async () => {
    setup();
    const callback = await start();
    codes.get("code-1")!.nonce = "wrong-nonce";
    expect((await request(callback)).headers.get("location")).toContain(
      "error=unable_to_get_user_info",
    );
    expect(rows("user")).toHaveLength(0);
  });
  it("rejects a token with an invalid signature", async () => {
    setup();
    corruptSignature = true;
    expect((await signIn()).headers.get("location")).toContain("error=unable_to_get_user_info");
    expect(rows("user")).toHaveLength(0);
  });
  it.each([false, true])(
    "binds UserInfo to the verified ID-token subject (reauthentication: %s)",
    async (reauthenticate) => {
      setup();
      await signIn();
      // A valid token for another subject must not become this user's account
      // through a UserInfo response naming their already-linked subject.
      const callback = await start(
        { sub: "other-subject" },
        false,
        `${origin}/app`,
        reauthenticate,
      );
      const before = structuredClone({
        users: rows("user"),
        accounts: rows("account"),
        sessions: rows("session"),
      });
      expect((await request(callback)).headers.get("location")).toContain("error=");
      expect({ users: rows("user"), accounts: rows("account"), sessions: rows("session") }).toEqual(
        before,
      );
      expect(await (await request("/account-security")).json()).toMatchObject({
        freshOidcAuth: false,
      });
    },
  );

  it.each([false, true])(
    "accepts matching UserInfo subjects (reauthentication: %s)",
    async (reauthenticate) => {
      setup();
      await signIn();
      const callback = await start({ sub: "subject-1" }, false, `${origin}/app`, reauthenticate);
      expect((await request(callback)).headers.get("location")).toBe(`${origin}/app`);
      expect(await (await request("/account-security")).json()).toMatchObject({
        freshOidcAuth: reauthenticate,
      });
    },
  );

  it("requires an ID token rather than downgrading to plain OAuth", async () => {
    setup();
    omitIdToken = true;
    expect((await signIn()).headers.get("location")).toContain("error=unable_to_get_user_info");
    expect(rows("user")).toHaveLength(0);
  });
  it("boots SSO-only while discovery is down and recovers without restart", async () => {
    vi.useFakeTimers();
    discoveryDown = true;
    setup({ passwordAuth: false });
    expect(
      (await request("/sign-in/social", { provider: "oidc", callbackURL: `${origin}/app` })).status,
    ).toBe(503);
    expect(auth.ssoAvailability()).toBe("unavailable");
    discoveryDown = false;
    await vi.advanceTimersByTimeAsync(1_001);
    expect((await signIn()).headers.get("location")).toBe(`${origin}/app`);
    expect(auth.ssoAvailability()).toBe("available");
  });
  it("rejects password auth when disabled", async () => {
    setup({ passwordAuth: false });
    for (const path of [
      "/sign-in/email",
      "/sign-up/email",
      "/request-password-reset",
      "/set-password",
      "/email-otp/send-verification-otp",
      "/sign-in/email-otp",
    ]) {
      expect(
        (await request(path, { email: "local@example.test", password: "test-password-123" }))
          .status,
      ).toBeGreaterThanOrEqual(400);
    }
    expect(rows("user")).toHaveLength(0);
  });
  it("starts Google sign-in without passwords or OIDC", async () => {
    setup({
      passwordAuth: false,
      oidc: undefined,
      social: {
        providers: [{ id: "google", name: "Google", clientId: "client", clientSecret: "secret" }],
      },
    });
    const response = await request("/sign-in/social", { provider: "google", callbackURL: origin });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      url: expect.stringMatching(/^https:\/\/accounts\.google\.com\//),
    });
  });
  it("refuses password-off without an alternative", () => {
    expect(() => setup({ passwordAuth: false, oidc: undefined })).toThrow(/requires OIDC/);
  });
});

describe("SSO-only account deletion", () => {
  it.each([
    ["missing", undefined],
    ["stale", -3_600],
    ["before-request-window", -61],
    ["outside-freshness-window", -300],
    ["future", 120],
    ["string", "0"],
    ["null", null],
  ])("rejects reauthentication with a %s signed auth_time", async (_name, offset) => {
    setup();
    await signIn();
    const authTime = typeof offset === "number" ? Math.floor(Date.now() / 1_000) + offset : offset;
    const response = await request(
      await start(
        {
          sub: "subject-1",
          email: "sso@example.test",
          email_verified: true,
          auth_time: authTime,
        },
        false,
        `${origin}/app`,
        true,
      ),
    );
    expect(response.headers.get("location")).toContain("error=");
    expect(await (await request("/account-security")).json()).toMatchObject({
      freshOidcAuth: false,
    });
    expect((await request("/delete-user", {})).status).toBe(403);
  });

  it("accepts a signed fractional auth_time within the request window", async () => {
    setup();
    await signIn();
    const response = await request(
      await start(
        {
          sub: "subject-1",
          email: "sso@example.test",
          email_verified: true,
          auth_time: Date.now() / 1_000 - 0.5,
        },
        false,
        `${origin}/app`,
        true,
      ),
    );
    expect(response.headers.get("location")).toBe(`${origin}/app`);
    expect(await (await request("/account-security")).json()).toMatchObject({
      freshOidcAuth: true,
    });
  });

  it("rejects provider authentication that ages out before the callback", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setup();
    await signIn();
    const callback = await start(undefined, false, `${origin}/app`, true);
    vi.setSystemTime(Date.now() + 6 * 60_000);
    const response = await request(callback);
    expect(response.headers.get("location")).toContain("error=");
    expect((await request("/delete-user", {})).status).toBe(403);
  });

  it("caps proof expiry at provider authentication even when the callback is delayed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    setup();
    await signIn();
    const authenticatedAt = Math.floor(Date.now() / 1_000) * 1_000;
    const callback = await start(undefined, false, `${origin}/app`, true);
    vi.setSystemTime(authenticatedAt + 4 * 60_000);
    expect((await request(callback)).headers.get("location")).toBe(`${origin}/app`);
    expect(await (await request("/account-security")).json()).toMatchObject({
      freshOidcAuth: true,
    });
    const proof = rows("verification").find((row) =>
      String(row.identifier).startsWith("oidc-reauth-"),
    )!;
    expect(proof.expiresAt).toEqual(new Date(authenticatedAt + 5 * 60_000));
    vi.setSystemTime(authenticatedAt + 5 * 60_000);
    expect((await request("/delete-user", {})).status).toBe(403);
  });

  it.each(["revoked", "expired"])(
    "rejects a callback after its initiating session is %s",
    async (kind) => {
      setup();
      await signIn();
      const callback = await start(undefined, false, `${origin}/app`, true);
      if (kind === "revoked") state.db.session = [];
      else rows("session")[0]!.expiresAt = new Date(0);
      const returned = await request(callback);
      expect(returned.headers.get("location")).toContain("error=");
      expect(rows("session")).toHaveLength(kind === "revoked" ? 0 : 1);
      expect(
        rows("verification").some((row) => String(row.identifier).startsWith("oidc-reauth-")),
      ).toBe(false);
    },
  );

  it("requires an existing link before starting reauthentication", async () => {
    setup();
    await request("/sign-up/email", {
      email: "local@example.test",
      password: "test-password-123",
      name: "Local",
    });
    expect(
      (
        await request("/sign-in/social", {
          provider: "oidc",
          additionalData: { reauthenticate: true },
        })
      ).status,
    ).toBe(403);
  });

  it.each(["same-email", "other-user", "unlinked", "reassigned"])(
    "rejects a different or changed linked identity (%s) before any mutation",
    async (kind) => {
      setup();
      await signIn();
      const originalCookies = cookies;
      if (kind === "other-user") {
        cookies = "";
        await signIn({ sub: "subject-2", email: "other@example.test", email_verified: true });
        cookies = originalCookies;
      }
      const callback = await start(
        kind === "same-email" || kind === "other-user"
          ? {
              sub: "subject-2",
              email: kind === "same-email" ? "sso@example.test" : "other@example.test",
              email_verified: true,
            }
          : undefined,
        false,
        `${origin}/app`,
        true,
      );
      if (kind === "unlinked") state.db.account = [];
      if (kind === "reassigned") rows("account")[0]!.userId = "different-user";
      const before = structuredClone({
        users: rows("user"),
        accounts: rows("account"),
        sessions: rows("session"),
      });
      expect((await request(callback)).headers.get("location")).toContain("error=");
      expect({ users: rows("user"), accounts: rows("account"), sessions: rows("session") }).toEqual(
        before,
      );
      expect(await (await request("/account-security")).json()).toMatchObject({
        freshOidcAuth: false,
      });
    },
  );

  it("rejects a signed reauthentication token from a different issuer", async () => {
    setup();
    await signIn();
    const callback = await start(
      {
        sub: "subject-1",
        iss: "https://other.example.test",
        email: "sso@example.test",
        email_verified: true,
      },
      false,
      `${origin}/app`,
      true,
    );
    expect((await request(callback)).headers.get("location")).toContain("error=");
    expect(rows("session")).toHaveLength(1);
    expect(await (await request("/account-security")).json()).toMatchObject({
      freshOidcAuth: false,
    });
  });

  it("consumes reauthentication callbacks atomically before exchanging the code", async () => {
    setup();
    await signIn();
    const callback = await start(undefined, false, `${origin}/app`, true);
    const exchanges = () =>
      vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/token")).length;
    const before = exchanges();
    const results = await Promise.all([request(callback), request(callback)]);
    expect(
      results.filter((response) => response.headers.get("location") === `${origin}/app`),
    ).toHaveLength(1);
    expect(exchanges() - before).toBe(1);
    expect(rows("session")).toHaveLength(2);
    const savedCookies = cookies;
    expect((await request(callback)).headers.get("location")).toContain("error=");
    cookies = savedCookies;
    expect(exchanges() - before).toBe(1);
  });

  it.each([false, true])(
    "cannot swap login and reauthentication codes (reauthentication: %s)",
    async (reauthenticate) => {
      setup();
      await signIn();
      const first = await start(undefined, false, `${origin}/app`, !reauthenticate);
      const second = await start(undefined, false, `${origin}/app`, reauthenticate);
      expect(codes.get("code-2")!.nonce).not.toBe(codes.get("code-3")!.nonce);
      expect(new URL(`${origin}${first}`).searchParams.get("state")).not.toBe(
        new URL(`${origin}${second}`).searchParams.get("state"),
      );
      const swapped = second.replace("code=code-3", "code=code-2");
      expect((await request(swapped)).headers.get("location")).toContain("error=");
      expect(rows("session")).toHaveLength(1);
      expect(await (await request("/account-security")).json()).toMatchObject({
        freshOidcAuth: false,
      });
    },
  );

  it("rejects replay of an earlier signed ID token under a fresh reauthentication state", async () => {
    setup();
    await signIn();
    await start(undefined, false, `${origin}/app`, true);
    const previous = codes.get("code-2")!;
    replayedIdToken = jwt({ ...previous.claims, nonce: previous.nonce });
    const callback = await start(undefined, false, `${origin}/app`, true);
    expect((await request(callback)).headers.get("location")).toContain("error=");
    expect(rows("session")).toHaveLength(1);
    expect(await (await request("/account-security")).json()).toMatchObject({
      freshOidcAuth: false,
    });
  });

  it.each(["missing-state", "changed-state", "missing-cookie", "expired-state"])(
    "rejects reauthentication with %s",
    async (kind) => {
      setup();
      await signIn();
      let callback = await start(undefined, false, `${origin}/app`, true);
      if (kind === "missing-state") callback = callback.replace(/state=[^&]+&/, "");
      if (kind === "changed-state") callback = callback.replace(/state=[^&]+/, "state=forged");
      if (kind === "missing-cookie") cookies = "";
      if (kind === "expired-state") {
        const value = rows("verification").find((row) =>
          String(row.identifier).startsWith("auth-state:"),
        )!;
        const data = JSON.parse(String(value.value));
        data.expiresAt = 0;
        value.value = JSON.stringify(data);
      }
      expect((await request(callback)).headers.get("location")).toContain("error=");
      expect(rows("session")).toHaveLength(1);
      expect(
        rows("verification").some((row) => String(row.identifier).startsWith("oidc-reauth-")),
      ).toBe(false);
    },
  );

  it.each(["https://attacker.example.test", "null", null])(
    "blocks cookie-authenticated CSRF from origin %s",
    async (untrustedOrigin) => {
      setup();
      await signIn();
      const before = rows("verification").length;
      const headers = { origin: untrustedOrigin, "sec-fetch-site": "cross-site" };
      expect(
        (
          await request(
            "/sign-in/social",
            { provider: "oidc", additionalData: { reauthenticate: true } },
            undefined,
            headers,
          )
        ).status,
      ).toBe(403);
      expect(rows("verification")).toHaveLength(before);
      await request(await start(undefined, false, `${origin}/app`, true));
      expect((await request("/delete-user", {}, undefined, headers)).status).toBe(403);
      expect((await request("/request-account-deletion", {}, undefined, headers)).status).toBe(403);
      expect(rows("user")).toHaveLength(1);
      expect((await request("/delete-user", {})).status).toBe(200);
    },
  );

  it("does not treat a query-string deletion token as verified POST proof", async () => {
    setup();
    await signIn();
    expect((await request("/delete-user?token=unverified", {})).status).toBe(403);
    expect(rows("user")).toHaveLength(1);
    await request("/request-account-deletion", {});
    const code = sentCodes.at(-1)!.match(/\b\d{6}\b/)![0];
    expect((await request(`/delete-user?token=${code}`, {})).status).toBe(403);
    expect(rows("user")).toHaveLength(1);
    expect((await request("/delete-user", { token: code })).status).toBe(200);
    expect((await request("/delete-user", { token: code })).status).not.toBe(200);
  });

  it.each(["nonce", "signature", "audience", "missing-subject"])(
    "rejects invalid signed reauthentication input (%s)",
    async (kind) => {
      setup();
      await signIn();
      const callback = await start(undefined, false, `${origin}/app`, true);
      const value = codes.get("code-2")!;
      if (kind === "nonce") value.nonce = "wrong-nonce";
      if (kind === "signature") corruptSignature = true;
      if (kind === "audience") value.claims.aud = "other-client";
      if (kind === "missing-subject") delete value.claims.sub;
      expect((await request(callback)).headers.get("location")).toContain("error=");
      expect(rows("session")).toHaveLength(1);
      expect(await (await request("/account-security")).json()).toMatchObject({
        freshOidcAuth: false,
      });
    },
  );

  it("never deletes through a GET callback, even with a valid emailed code", async () => {
    setup();
    await signIn();
    await request("/request-account-deletion", {});
    const code = sentCodes.at(-1)!.match(/\b\d{6}\b/)![0];
    expect(
      (await request(`/delete-user/callback?token=${code}`, undefined, undefined, { origin: null }))
        .status,
    ).toBe(403);
    expect(rows("user")).toHaveLength(1);
    expect((await request("/delete-user", { token: code })).status).toBe(200);
  });

  it("supports reauthentication started by native bearer without a browser session cookie", async () => {
    setup();
    await signIn();
    const token = String(rows("session")[0]!.token);
    cookies = "";
    const started = await request("/exact-sign-in/start", {});
    const { verifier, challenge } = (await started.json()) as Record<string, string>;
    const response = await request(
      "/sign-in/social",
      {
        provider: "oidc",
        callbackURL: `rakazo://sign-in?${new URLSearchParams({ challenge: challenge! })}`,
        additionalData: { reauthenticate: true },
      },
      token,
      { origin: null },
    );
    expect(response.status).toBe(200);
    const url = new URL(((await response.json()) as { url: string }).url);
    const nonce = url.searchParams.get("nonce")!;
    codes.set("native-reauth", {
      nonce,
      challenge: url.searchParams.get("code_challenge")!,
      claims: {
        sub: "subject-1",
        email: "sso@example.test",
        email_verified: true,
        auth_time: Math.floor(Date.now() / 1000),
      },
    });
    const authorize = `${issuer}/authorize?state=${url.searchParams.get("state")}`;
    await request(
      `/expo-authorization-proxy?${new URLSearchParams({ authorizationURL: authorize })}`,
    );
    const returned = await request(
      `/callback/oidc?state=${url.searchParams.get("state")}&code=native-reauth`,
    );
    const destination = new URL(returned.headers.get("location")!);
    expect(destination.protocol).toBe("rakazo:");
    cookies = "";
    const exchanged = await request("/exact-sign-in/exchange", {
      code: destination.searchParams.get("code"),
      verifier,
    });
    const { token: bearer } = (await exchanged.json()) as { token: string };
    expect(
      await (await request("/account-security", undefined, bearer, { origin: null })).json(),
    ).toMatchObject({ freshOidcAuth: true });
    expect((await request("/delete-user", {}, bearer, { origin: null })).status).toBe(200);
  });

  it("requires an authenticated session before starting reauthentication", async () => {
    setup();
    const response = await request("/sign-in/social", {
      provider: "oidc",
      callbackURL: `${origin}/app`,
      additionalData: { reauthenticate: true },
    });
    expect(response.status).toBe(401);
    expect(rows("session")).toHaveLength(0);
  });

  it("does not trust client-supplied reauthentication context", async () => {
    setup();
    await signIn();
    const userId = rows("user")[0]!.id;
    await request(
      await start(undefined, false, `${origin}/app`, false, {
        reauthUserId: userId,
        reauthStartedAt: Math.floor(Date.now() / 1_000),
        reauthExpiresAt: Date.now() + 300_000,
        serverContext: {
          reauthUserId: userId,
          reauthExpiresAt: Date.now() + 300_000,
          reauthAccountIds: [rows("account")[0]!.accountId],
          reauthSessionToken: rows("session")[0]!.token,
        },
      }),
    );
    expect(await (await request("/account-security")).json()).toMatchObject({
      freshOidcAuth: false,
    });
    expect((await request("/delete-user", {})).status).toBe(403);
  });

  it("does not let client authorization parameters weaken reauthentication", async () => {
    setup();
    await signIn();
    const response = await request("/sign-in/social", {
      provider: "oidc",
      callbackURL: `${origin}/app`,
      disableRedirect: true,
      additionalData: { reauthenticate: true },
      additionalParams: { prompt: "none", max_age: "86400" },
    });
    expect(response.status).toBe(200);
    const url = new URL(((await response.json()) as { url: string }).url);
    expect(url.searchParams.get("prompt")).toBe("login");
    expect(url.searchParams.get("max_age")).toBe("0");
  });

  it.each(["state", "nonce", "code_challenge", "redirect_uri"])(
    "rejects client overrides of protocol parameter %s",
    async (parameter) => {
      setup();
      await signIn();
      const response = await request("/sign-in/social", {
        provider: "oidc",
        additionalData: { reauthenticate: true },
        additionalParams: { [parameter]: "attacker-controlled" },
      });
      expect(response.status).toBe(400);
      expect(rows("session")).toHaveLength(1);
    },
  );

  it("sends configured authorization parameters on sign-in and reauthentication", async () => {
    setup({
      oidc: {
        issuer,
        clientId: "test-client",
        clientSecret: "test-client-secret",
        name: "SSO",
        scopes: ["openid", "email", "profile"],
        allowSignupBypass: false,
        authorizationParams: { domain_hint: "example.test" },
      },
    });
    await signIn();
    const [ordinary, reauthentication] = await Promise.all(
      [false, true].map(async (reauthenticate) => {
        const response = await request("/sign-in/social", {
          provider: "oidc",
          callbackURL: `${origin}/app`,
          disableRedirect: true,
          additionalData: { reauthenticate },
        });
        return new URL(((await response.json()) as { url: string }).url);
      }),
    );
    expect(ordinary!.searchParams.get("domain_hint")).toBe("example.test");
    expect(reauthentication!.searchParams.get("domain_hint")).toBe("example.test");
    expect(reauthentication!.searchParams.get("prompt")).toBe("login");
  });

  it("keeps ordinary and explicit sign-in policy separate in concurrent requests", async () => {
    setup();
    await signIn();
    const urls = await Promise.all(
      [false, true].map(async (reauthenticate) => {
        const response = await request("/sign-in/social", {
          provider: "oidc",
          callbackURL: `${origin}/app`,
          disableRedirect: true,
          additionalData: { reauthenticate },
        });
        expect(response.status).toBe(200);
        return new URL(((await response.json()) as { url: string }).url);
      }),
    );
    expect(urls[0]!.searchParams.get("prompt")).toBeNull();
    expect(urls[0]!.searchParams.get("max_age")).toBeNull();
    expect(urls[1]!.searchParams.get("prompt")).toBe("login");
    expect(urls[1]!.searchParams.get("max_age")).toBe("0");
  });

  it("does not transfer a previous reauthentication proof to a normal sign-in", async () => {
    setup();
    await signIn();
    await request(await start(undefined, false, `${origin}/app`, true));
    expect(await (await request("/account-security")).json()).toMatchObject({
      freshOidcAuth: true,
    });
    await signIn();
    expect(await (await request("/account-security")).json()).toMatchObject({
      freshOidcAuth: false,
    });
    expect((await request("/delete-user", {})).status).toBe(403);
  });

  it("requires explicit reauthentication instead of treating SSO sign-in as fresh proof", async () => {
    setup();
    await signIn({
      sub: "subject-1",
      email: "sso@example.test",
      email_verified: true,
      auth_time: Math.floor(Date.now() / 1000) - 86400,
    });
    expect(await (await request("/account-security")).json()).toMatchObject({
      freshOidcAuth: false,
    });
    expect((await request("/delete-user", {})).status).toBe(403);
    await request(await start(undefined, false, `${origin}/app`, true));
    expect(await (await request("/account-security")).json()).toMatchObject({
      freshOidcAuth: true,
    });
    expect((await request("/delete-user", {})).status).toBe(200);
    expect(rows("user")).toHaveLength(0);
  });
  it("confirms identity for the session a fresh SSO sign-in creates", async () => {
    setup();
    await signIn();
    const confirmed = (row: Record<string, unknown>) =>
      auth.hasRecentIdentityConfirmation({
        sessionId: String(row.id),
        userId: String(row.userId),
      });
    const first = rows("session").at(-1)!;
    expect(await confirmed(first)).toBe(false);
    expect((await request("/confirm-identity", {})).status).toBe(400);
    await request(await start(undefined, false, `${origin}/app`, true));
    const current = rows("session").at(-1)!;
    expect(current.id).not.toBe(first.id);
    expect(await confirmed(current)).toBe(true);
    expect(await confirmed(first)).toBe(false);
    expireOidcProofs();
    expect(await confirmed(current)).toBe(false);
  });
  it("refuses a stale session, then accepts fresh reauthentication", async () => {
    setup();
    await signIn();
    await request(await start(undefined, false, `${origin}/app`, true));
    expireOidcProofs();
    expect((await request("/delete-user", {})).status).toBe(403);
    await signIn();
    expect((await request("/delete-user", {})).status).toBe(403);
    await request(await start(undefined, false, `${origin}/app`, true));
    expect((await request("/delete-user", {})).status).toBe(200);
    expect(rows("user")).toHaveLength(0);
  });
  it("accepts an emailed deletion code from a stale bearer session", async () => {
    setup();
    await signIn();
    const sessionToken = String(rows("session")[0]!.token);
    expireOidcProofs();
    cookies = "";
    // A token copied from the session table is not a session.
    const raw = { authorization: `Bearer ${sessionToken}` };
    expect((await request("/request-account-deletion", {}, undefined, raw)).status).toBe(401);
    expect((await request("/delete-user", {}, undefined, raw)).status).toBe(401);
    const reauth = { provider: "oidc", additionalData: { reauthenticate: true } };
    expect((await request("/sign-in/social", reauth, undefined, raw)).status).toBe(401);
    expect((await request("/delete-user", { token: "wrong-code" }, sessionToken)).status).not.toBe(
      200,
    );
    expect((await request("/request-account-deletion", {}, sessionToken)).status).toBe(200);
    const code = sentCodes.at(-1)!.match(/\b\d{6}\b/)![0];
    const deleted = await request("/delete-user", { token: code }, sessionToken);
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    expect(rows("user")).toHaveLength(0);
  });
  it("binds provider reauthentication to the signed-in account", async () => {
    setup();
    await signIn();
    const rejected = await request(
      await start(
        { sub: "other-subject", email: "other@example.test", email_verified: true },
        false,
        `${origin}/app`,
        true,
      ),
    );
    expect(rejected.headers.get("location")).toContain("error=unable_to_get_user_info");
    expect(rows("user")).toHaveLength(1);
    expect(rows("session")).toHaveLength(1);
    const confirmed = await request(await start(undefined, false, `${origin}/app`, true));
    expect(confirmed.headers.get("location")).toBe(`${origin}/app`);
    expect((await request("/delete-user", {})).status).toBe(200);
  });
  it("refuses newly minted sessions that did not authenticate with OIDC", async () => {
    setup();
    await signIn();
    // A valid server-side session alone must not manufacture provider proof.
    state.db.session!.push({
      ...rows("session")[0],
      id: "unproven-session",
      token: "unproven-token",
      createdAt: new Date(),
    });
    cookies = "";
    expect((await request("/delete-user", {}, "unproven-token")).status).toBe(403);
    expect(rows("user")).toHaveLength(1);
  });
  it("exhausts a deletion code after three incorrect submissions", async () => {
    setup();
    await signIn();
    await request("/request-account-deletion", {});
    const token = sentCodes.at(-1)!.match(/\b\d{6}\b/)![0];
    const wrong = token === "000000" ? "111111" : "000000";
    for (let i = 0; i < 3; i++)
      expect((await request("/delete-user", { token: wrong })).status).toBe(400);
    expect((await request("/delete-user", { token })).status).toBe(400);
    expect(rows("user")).toHaveLength(1);
  });
  it("rejects expired and wrong-account deletion codes", async () => {
    setup();
    await signIn();
    await request("/request-account-deletion", {});
    const code = sentCodes.at(-1)!.match(/\b\d{6}\b/)![0];
    const verification = rows("verification").find(
      (value) => value.identifier === `delete-code-${rows("session").at(-1)!.id}`,
    )!;
    verification.expiresAt = new Date(0);
    expect((await request("/delete-user", { token: code })).status).not.toBe(200);
    await request("/request-account-deletion", {});
    const otherCode = sentCodes.at(-1)!.match(/\b\d{6}\b/)![0];
    cookies = "";
    await signIn({ sub: "subject-2", email: "other@example.test", email_verified: true });
    expect((await request("/delete-user", { token: otherCode })).status).not.toBe(200);
    expect(rows("user")).toHaveLength(2);
  });
  it.each([true, false])(
    "keeps password deletion for credential accounts (password auth: %s)",
    async (passwordAuth) => {
      setup();
      await request("/sign-up/email", {
        email: "local@example.test",
        password: "test-password-123",
        name: "Local",
      });
      setup({ passwordAuth });
      expect(await (await request("/account-security")).json()).toMatchObject({
        hasPassword: true,
        passwordChangeEnabled: passwordAuth,
      });
      if (!passwordAuth) {
        expect(
          (
            await request("/change-password", {
              currentPassword: "test-password-123",
              newPassword: "new-password-123",
            })
          ).status,
        ).toBe(403);
      }
      expect((await request("/request-account-deletion", {})).status).toBe(400);
      expect((await request("/delete-user", {})).status).toBe(400);
      expect((await request("/delete-user", { password: "wrong-password" })).status).toBe(400);
      expect((await request("/delete-user", { password: "test-password-123" })).status).toBe(200);
    },
  );
});

it("counts only stored OIDC subjects bound to the current issuer", async () => {
  const account = {
    providerId: "oidc",
    accountId: oidcAccountSubject(issuer, "subject-1"),
    idToken: jwt({ sub: "subject-1" }),
  };
  const sealed = { ...account, idToken: await sealIdToken(secret, account.idToken) };
  expect(await isCurrentOidcAccount(account, issuer, secret)).toBe(true);
  expect(await isCurrentOidcAccount(sealed, issuer, secret)).toBe(true);
  expect(await isCurrentOidcAccount(sealed, issuer, "another-secret-with-32-characters!")).toBe(
    false,
  );
  expect(await isCurrentOidcAccount(account, undefined, secret)).toBe(false);
  expect(await isCurrentOidcAccount(account, "https://replacement.example.test", secret)).toBe(
    false,
  );
  expect(await isCurrentOidcAccount({ ...account, providerId: "credential" }, issuer, secret)).toBe(
    false,
  );
  expect(await isCurrentOidcAccount({ ...account, accountId: "unbound" }, issuer, secret)).toBe(
    false,
  );
  expect(await isCurrentOidcAccount({ ...account, idToken: null }, issuer, secret)).toBe(false);
  expect(await isCurrentOidcAccount({ ...account, idToken: "malformed" }, issuer, secret)).toBe(
    false,
  );
});

describe("directory accounts", () => {
  const now = () => new Date();

  /** An account the directory made: no login yet, its profile managed by the directory. */
  function provisionedAccount(id = "provisioned-1", email = "sso@example.test") {
    rows("user").push({
      id,
      name: "Provisioned",
      email,
      emailVerified: false,
      createdAt: now(),
      updatedAt: now(),
    });
    directorySubjects.set(id, `scim-${id}`);
    provisionedUsers.add(id);
    return id;
  }

  it("refuses a deactivated account's sign-in and its existing sessions", async () => {
    setup();
    const credentials = { email: "local@example.test", password: "test-password-123" };
    expect((await request("/sign-up/email", { ...credentials, name: "Local" })).status).toBe(200);
    expect(await (await request("/get-session")).json()).toMatchObject({
      user: { email: "local@example.test" },
    });
    rows("user")[0]!.deactivatedAt = now();

    expect(await (await request("/get-session")).json()).toBeNull();
    cookies = "";
    const refused = await request("/sign-in/email", credentials);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "ACCOUNT_DEACTIVATED" });

    delete rows("user")[0]!.deactivatedAt;
    expect((await request("/sign-in/email", credentials)).status).toBe(200);
  });

  it("refuses a deactivated account's SSO sign-in", async () => {
    setup();
    await signIn();
    rows("user")[0]!.deactivatedAt = now();
    cookies = "";
    const sessions = rows("session").length;
    const response = await signIn();
    expect(response.headers.get("location")).toContain("error=ACCOUNT_DEACTIVATED");
    expect(rows("session")).toHaveLength(sessions);
  });

  it("claims an account the directory made on its first SSO sign-in", async () => {
    setup({ directoryProvisioning: true }, false);
    const userId = provisionedAccount();
    const response = await signIn();
    expect(response.headers.get("location")).toBe(`${origin}/app`);
    expect(rows("user")).toHaveLength(1);
    expect(rows("account")).toEqual([expect.objectContaining({ userId, providerId: "oidc" })]);
    expect(rows("user")[0]?.emailVerified).toBe(true);
    // The link is now the account's own; signing in again needs no claim.
    cookies = "";
    expect((await signIn()).headers.get("location")).toBe(`${origin}/app`);
  });

  it("admits a directory account while registration is closed", async () => {
    setup({ directoryProvisioning: true, signupsEnabled: "false" }, false);
    provisionedAccount();
    expect((await signIn()).headers.get("location")).toBe(`${origin}/app`);

    // An account the directory no longer provisions follows the signup policy again.
    cookies = "";
    provisionedAccount("provisioned-2", "second@example.test");
    provisionedUsers.delete("provisioned-2");
    const refused = await signIn({
      sub: "subject-2",
      email: "second@example.test",
      email_verified: true,
    });
    expect(refused.headers.get("location")).toContain("error=REGISTRATION_CLOSED");
  });

  it.each([
    [
      "the provider email is unverified",
      () => provisionedAccount(),
      { sub: "subject-1", email: "sso@example.test", email_verified: false },
    ],
    [
      // An emailed code leaves no login row, only the workspace the first sign-in made.
      "someone already signed in to it",
      () => signedInUsers.add(provisionedAccount()),
      undefined,
    ],
    [
      // Nothing is linked to an account while it is off, so turning it back on adds no login.
      "the account is deactivated",
      () => {
        const userId = provisionedAccount();
        rows("user").find((row) => row.id === userId)!.deactivatedAt = now();
      },
      undefined,
    ],
    [
      "the directory adopted an account it did not make",
      () => {
        const userId = provisionedAccount();
        directorySubjects.set(userId, null);
      },
      undefined,
    ],
  ])("does not claim the account when %s", async (_case, seed, claims) => {
    setup({ directoryProvisioning: true }, false);
    seed();
    const response = await signIn(claims);
    expect(response.headers.get("location")).toContain("error=account_not_linked");
    expect(rows("account").filter((row) => row.providerId === "oidc")).toHaveLength(0);
  });

  it("never links by email without directory provisioning", async () => {
    setup({}, false);
    provisionedAccount();
    const response = await signIn();
    expect(response.headers.get("location")).toContain("error=account_not_linked");
    expect(rows("account")).toHaveLength(0);
  });
});

it("uses a signed Apple secret on Better Auth's first and renewed token exchanges", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  setup({
    social: {
      providers: [
        {
          id: "apple",
          name: "Apple",
          clientId: "service",
          teamId: "team",
          keyId: "key",
          privateKey: pem,
        },
      ],
    },
  });
  const secrets: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url, init) => {
      const sentSecret = new URLSearchParams(init.body).get("client_secret");
      if (sentSecret) secrets.push(sentSecret);
      return Response.json({
        access_token: "offline-access",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }),
  );
  const exchange = async () => {
    const response = await request("/sign-in/social", {
      provider: "apple",
      callbackURL: `${origin}/app`,
    });
    const url = new URL(((await response.json()) as { url: string }).url);
    await request(`/callback/apple?code=offline-code&state=${url.searchParams.get("state")}`);
  };
  await exchange();
  vi.setSystemTime(new Date("2026-05-20T00:00:00Z"));
  await exchange();
  expect(secrets).toHaveLength(2);
  for (const token of secrets) {
    expect(token.split(".")).toHaveLength(3);
    expect(JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString())).toMatchObject({
      sub: "service",
      iss: "team",
    });
  }
  expect(secrets[1]).not.toBe(secrets[0]);
});

it.each([
  ["google", "", true],
  ["google", "former@example.test", true],
  ["apple", "", false],
  ["apple", "former@example.test", false],
  ["apple", "", true],
  ["apple", "former@example.test", true],
])(
  "rejects unproven %s mailbox ownership with allowlist %j",
  async (providerId, signupAllowlist, verifiedClaim) => {
    const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    setup({
      signupAllowlist,
      social: {
        providers: [
          {
            id: "google",
            name: "Google",
            clientId: "offline-client",
            clientSecret: "offline-secret",
          },
          {
            id: "apple",
            name: "Apple",
            clientId: "service",
            teamId: "team",
            keyId: "key",
            privateKey: pem,
          },
        ],
      },
    });
    const provider = (await auth.$context).socialProviders.find((item) => item.id === providerId)!;
    if (!provider.idToken || !("jwks" in provider.idToken)) throw new Error("Missing verifier");
    provider.idToken.jwks = async () => publicKey as never;
    expect(
      (
        await request("/sign-in/social", {
          provider: providerId,
          idToken: {
            token: jwt({ sub: "unbound", email: "former@example.test", email_verified: true }),
          },
        })
      ).status,
    ).toBe(403);
    const initiation = await request("/sign-in/social", {
      provider: providerId,
      callbackURL: `${origin}/app`,
    });
    const authorization = new URL(((await initiation.json()) as { url: string }).url);
    provider.validateAuthorizationCode = async () => ({
      accessToken: "offline-token",
      tokenType: "Bearer",
      idToken: jwt({
        iss: providerId === "google" ? "https://accounts.google.com" : "https://appleid.apple.com",
        aud: providerId === "google" ? "offline-client" : "service",
        sub: "former-owner",
        email: "former@example.test",
        email_verified: verifiedClaim,
        nonce: authorization.searchParams.get("nonce"),
        name: "Test",
      }),
    });
    const response = await request(
      `/callback/${providerId}?code=offline-code&state=${authorization.searchParams.get("state")}`,
    );
    expect(response.headers.get("location")).toContain("error=EMAIL_VERIFICATION_REQUIRED");
    expect(rows("user")).toHaveLength(0);
    expect(rows("account")).toHaveLength(0);
    expect(rows("session")).toHaveLength(0);
  },
);

it.each([
  ["google", "local@example.test"],
  ["google", "other@example.test"],
  ["apple", "local@example.test"],
  ["apple", "relay@privaterelay.example.test"],
])(
  "links %s only for the authenticated account's verified email (%s)",
  async (providerId, email) => {
    const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    setup({
      social: {
        providers: [
          {
            id: "google",
            name: "Google",
            clientId: "offline-client",
            clientSecret: "offline-secret",
          },
          {
            id: "apple",
            name: "Apple",
            clientId: "service",
            teamId: "team",
            keyId: "key",
            privateKey: pem,
          },
        ],
      },
    });
    const input = { provider: providerId, callbackURL: `${origin}/app` };
    expect((await request("/link-social", input)).status).toBe(401);
    expect(
      (
        await request("/sign-up/email", {
          email: "local@example.test",
          password: "test-password-123",
          name: "Test",
        })
      ).status,
    ).toBe(200);
    const linked = await request("/link-social", input);
    expect(linked.status).toBe(200);
    expect(new URL(((await linked.json()) as { url: string }).url).origin).toBe(
      providerId === "google" ? "https://accounts.google.com" : "https://appleid.apple.com",
    );
    rows("user")[0]!.emailVerified = true;
    const rawLink = await request("/link-social", {
      ...input,
      idToken: { token: jwt({ sub: "unbound", email, email_verified: true }) },
    });
    expect(rawLink.status).toBe(403);
    expect(await rawLink.json()).toMatchObject({ message: "Browser sign-in required" });
    expect(rows("account")).toHaveLength(1);
    expect(rows("account")[0]!.providerId).toBe("credential");
    const provider = (await auth.$context).socialProviders.find((item) => item.id === providerId)!;
    provider.validateAuthorizationCode = async () => ({
      accessToken: "offline-token",
      tokenType: "Bearer",
      idToken: jwt({
        sub: "linked-subject",
        email,
        email_verified: true,
        name: "Test",
        iss: providerId === "google" ? "https://accounts.google.com" : "https://appleid.apple.com",
        aud: providerId === "google" ? "offline-client" : "service",
        nonce: authorization.searchParams.get("nonce"),
      }),
    });
    if (!provider.idToken || !("jwks" in provider.idToken)) throw new Error("Missing verifier");
    provider.idToken.jwks = async () => publicKey as never;
    const retry = await request("/link-social", input);
    const authorization = new URL(((await retry.json()) as { url: string }).url);
    const callback = await request(
      `/callback/${providerId}?code=offline-code&state=${authorization.searchParams.get("state")}`,
    );
    const matches = email === "local@example.test";
    if (matches) expect(callback.headers.get("location")).toBe(`${origin}/app`);
    else expect(callback.headers.get("location")).toContain("error=email_does_not_match");
    expect(rows("account").some((account) => account.providerId === providerId)).toBe(matches);
    expect(rows("user")).toHaveLength(1);
    expect(rows("user")[0]!.email).toBe("local@example.test");
    expect(
      (await request("/link-social", { ...input, callbackURL: "https://accounts.google.com/" }))
        .status,
    ).toBe(403);
    expect(
      (await request("/link-social", input, undefined, { origin: "https://accounts.google.com" }))
        .status,
    ).toBe(403);
  },
);

it("reports only the authenticated user's linked provider ids", async () => {
  setup();
  expect((await request("/account-security")).status).toBe(401);
  await signIn();
  const account = rows("account")[0]!;
  state.db.account!.push({
    ...account,
    id: "other-provider-account",
    providerId: "social-example",
  });
  state.db.account!.push({
    ...account,
    id: "other-user-account",
    userId: "different-user",
    providerId: "private-provider",
  });
  const response = await request("/account-security");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    linkedProviderIds: ["oidc", "social-example"],
  });
});

describe.each(["google", "apple"] as const)("%s ordinary OAuth boundary", (providerId) => {
  async function linked() {
    const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    setup({
      email: undefined,
      social: {
        providers: [
          providerId === "google"
            ? {
                id: "google",
                name: "Google",
                clientId: "offline-client",
                clientSecret: "offline-secret",
              }
            : {
                id: "apple",
                name: "Apple",
                clientId: "offline-client",
                teamId: "team",
                keyId: "key",
                privateKey: pem,
              },
        ],
      },
    });
    await request("/sign-up/email", {
      email: "owner@example.test",
      password: "test-password-123",
      name: "Test",
    });
    rows("user")[0]!.emailVerified = true;
    Object.assign(rows("account")[0]!, { providerId, accountId: "own-subject", password: null });
    const provider = (await auth.$context).socialProviders.find((p) => p.id === providerId)!;
    // Replace only remote signing-key retrieval; verify signature, issuer, audience and nonce.
    if (!provider.idToken || !("jwks" in provider.idToken)) throw new Error("Missing verifier");
    provider.idToken.jwks = async () => publicKey as never;
    return String(rows("session")[0]!.token);
  }
  async function begin() {
    const response = await request("/sign-in/social", {
      provider: providerId,
      callbackURL: `${origin}/app`,
    });
    expect(response.status).toBe(200);
    return new URL(((await response.json()) as { url: string }).url);
  }
  async function callback(
    url: URL,
    subject = "own-subject",
    extra: Record<string, unknown> = {},
    callbackProvider = providerId,
  ) {
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const endpoint = new URL(input instanceof Request ? input.url : String(input));
        if (
          endpoint.hostname === "oauth2.googleapis.com" ||
          endpoint.hostname === "appleid.apple.com"
        )
          return json({
            access_token: "offline-access",
            token_type: "Bearer",
            expires_in: 300,
            id_token: jwt({
              iss:
                providerId === "google"
                  ? "https://accounts.google.com"
                  : "https://appleid.apple.com",
              aud: "offline-client",
              sub: subject,
              email: "owner@example.test",
              email_verified: true,
              nonce: url.searchParams.get("nonce"),
              ...extra,
            }),
          });
        return originalFetch(input, init);
      }),
    );
    return request(
      `/callback/${callbackProvider}?code=offline-code&state=${url.searchParams.get("state")}`,
    );
  }
  it("names the provider in the sign-in event", async () => {
    await linked();
    expect(storedSignInMetadata()).toEqual({ via: "/sign-up/email" });
    await callback(await begin());
    expect(storedSignInMetadata()).toEqual({ via: "/callback/:id", providerId });
  });
  it("signs a returning desktop user in through a separate browser", async () => {
    await linked();
    cookies = "";
    const verifier = "desktop-verifier-with-enough-entropy-for-the-test";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const params = new URLSearchParams({ nonce: "n1", returnTo: `${origin}/app`, challenge });
    const response = await request("/sign-in/social", {
      provider: providerId,
      callbackURL: `${DESKTOP_SSO_RETURN_URL}?${params}`,
      disableRedirect: true,
    });
    const url = new URL(((await response.json()) as { url: string }).url);
    const desktopCookies = cookies;
    cookies = "";
    const handoff = await request(
      `/expo-authorization-proxy?${new URLSearchParams({ authorizationURL: url.href })}`,
    );
    expect(handoff.headers.get("location")).toBe(url.href);
    const returned = new URL((await callback(url)).headers.get("location")!);
    const exchange = () =>
      request(
        "/exact-sign-in/exchange",
        { code: returned.searchParams.get("code"), verifier },
        undefined,
        { origin: null },
      );
    // Electron's main process has no Origin. Sending the desktop's state cookie triggers CSRF protection.
    cookies = desktopCookies;
    expect((await exchange()).status).toBe(403);
    cookies = "";
    const exchanged = await exchange();
    expect(exchanged.status).toBe(200);
    const { token } = (await exchanged.json()) as { token: string };
    expect(await (await request("/get-session", undefined, token)).json()).toMatchObject({
      user: { email: "owner@example.test" },
    });
  });
  it.each([undefined, 1])(
    "cached OAuth with auth_time %s never grants sensitive proof",
    async (authTime) => {
      await linked();
      const url = await begin();
      expect(
        (await callback(url, "own-subject", authTime ? { auth_time: authTime } : {})).headers.get(
          "location",
        ),
      ).toBe(`${origin}/app`);
      const session = rows("session").at(-1)!;
      expect(
        await auth.hasRecentIdentityConfirmation({
          sessionId: String(session.id),
          userId: String(session.userId),
        }),
      ).toBe(false);
      expect(await (await request("/account-security")).json()).toMatchObject({
        freshOidcAuth: false,
        emailDeletion: false,
        ssoLinked: false,
      });
      expect((await request("/delete-user", {})).status).toBe(403);
      expect(rows("user")).toHaveLength(1);
      expect(recordSecurityEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "auth.identity.confirmed" }),
      );
    },
  );
  it.runIf(providerId === "google")(
    "accepts recent signed Google authentication only for deletion",
    async () => {
      await linked();
      const url = await begin();
      expect(url.searchParams.get("claims")).toContain("auth_time");
      await callback(url, "own-subject", { auth_time: Math.floor(Date.now() / 1000) });
      expect(await (await request("/account-security")).json()).toMatchObject({
        recentDeletionAuth: true,
        freshOidcAuth: false,
      });
      expect((await request("/delete-user", {})).status).toBe(200);
    },
  );
  it.runIf(providerId === "google")(
    "binds Google deletion reauthentication to the linked account and a recent authentication",
    async () => {
      await linked();
      async function challenge() {
        const response = await request("/sign-in/social", {
          provider: providerId,
          callbackURL: `${origin}/app`,
          additionalData: { reauthenticate: true },
        });
        expect(response.status).toBe(200);
        return new URL(((await response.json()) as { url: string }).url);
      }
      await callback(await challenge(), "own-subject", { auth_time: 1 });
      expect((await request("/delete-user", {})).status).toBe(403);
      await callback(await challenge(), "own-subject", {
        auth_time: Math.floor(Date.now() / 1000),
      });
      expect((await request("/delete-user", {})).status).toBe(200);
    },
  );
  it("refuses unsupported or unbound social step-up", async () => {
    await linked();
    for (const idToken of [undefined, { token: "unbound" }]) {
      if (providerId === "google" && !idToken) continue;
      expect(
        (
          await request("/sign-in/social", {
            provider: providerId,
            callbackURL: `${origin}/app`,
            additionalData: { reauthenticate: true },
            ...(idToken ? { idToken } : {}),
          })
        ).status,
      ).toBe(403);
    }
  });
  it("never takes over a verified local account by matching a provider email", async () => {
    await linked();
    rows("account")[0]!.providerId = "credential";
    const sessions = rows("session").length;
    cookies = "";
    const response = await request("/sign-in/social", {
      provider: providerId,
      callbackURL: `${origin}/app`,
    });
    const url = new URL(((await response.json()) as { url: string }).url);
    expect((await callback(url, "former-owner")).headers.get("location")).toContain("error=");
    expect(rows("user")).toHaveLength(1);
    expect(rows("account")).toHaveLength(1);
    expect(rows("account")[0]!.providerId).toBe("credential");
    expect(rows("session")).toHaveLength(sessions);
    expect(await (await request("/get-session")).json()).toBeNull();
  });
  it.each([true, false])(
    "joins a local account on a provider-hosted mailbox only when it is verified (%s)",
    async (localVerified) => {
      await linked();
      const hosted = providerId === "google" ? "owner@gmail.com" : "owner@icloud.com";
      Object.assign(rows("user")[0]!, { email: hosted, emailVerified: localVerified });
      rows("account")[0]!.providerId = "credential";
      cookies = "";
      const url = await begin();
      const location = (await callback(url, "hosted-subject", { email: hosted })).headers.get(
        "location",
      );
      expect(rows("user")).toHaveLength(1);
      if (localVerified) {
        expect(location).toBe(`${origin}/app`);
        expect(rows("account").map((account) => account.providerId)).toEqual([
          "credential",
          providerId,
        ]);
      } else {
        expect(location).toContain("error=account_not_linked");
        expect(rows("account")).toHaveLength(1);
      }
    },
  );
  it.each([6, 11])(
    "allows ordinary sign-in only within the OAuth window (%i minutes)",
    async (minutes) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      await linked();
      const response = await request("/sign-in/social", {
        provider: providerId,
        callbackURL: `${origin}/app`,
      });
      const url = new URL(((await response.json()) as { url: string }).url);
      vi.setSystemTime(Date.now() + minutes * 60_000);
      const result = await callback(url);
      if (minutes < 10) expect(result.headers.get("location")).toBe(`${origin}/app`);
      else expect(result.headers.get("location")).toContain("error=");
      expect((await request("/delete-user", {})).status).toBe(403);
    },
  );
  it.each(["wrong nonce", "wrong issuer", "wrong audience"])(
    "rejects %s during ordinary sign-in",
    async (failure) => {
      await linked();
      const url = await begin();
      const extra =
        failure === "wrong nonce"
          ? { nonce: "borrowed" }
          : failure === "wrong issuer"
            ? { iss: "https://attacker.example.test" }
            : { aud: "other-client" };
      expect((await callback(url, "own-subject", extra)).headers.get("location")).toContain(
        "error=",
      );
      expect((await request("/delete-user", {})).status).toBe(403);
    },
  );
  it("consumes concurrent callbacks once and rejects replay", async () => {
    await linked();
    const url = await begin();
    const results = await Promise.all([callback(url), callback(url)]);
    expect(results.filter((r) => r.headers.get("location") === `${origin}/app`)).toHaveLength(1);
    expect((await callback(url)).headers.get("location")).toContain("error=");
  });
});

it.each([
  ["google", "ios", "open"],
  ["apple", "android", "open"],
  ["google", "ios", "closed"],
  ["apple", "android", "closed"],
  ["google", "ios", "allowlist"],
  ["apple", "android", "allowlist"],
])(
  "preserves %s %s attribution and enforces %s signup policy",
  async (providerId, surface, policy) => {
    const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    setup({
      signupsEnabled: policy === "closed" ? "false" : "true",
      signupAllowlist: policy === "allowlist" ? "allowed@example.test" : "",
      oidc: {
        issuer,
        clientId: "test-client",
        clientSecret: "test-secret",
        name: "SSO",
        allowSignupBypass: true,
        scopes: ["openid", "email", "profile"],
      },
      social: {
        providers: [
          {
            id: "google",
            name: "Google",
            clientId: "offline-client",
            clientSecret: "offline-secret",
          },
          {
            id: "apple",
            name: "Apple",
            clientId: "service",
            teamId: "team",
            keyId: "key",
            privateKey: pem,
          },
        ],
      },
    });
    const originalAttribution = encodeURIComponent(
      JSON.stringify({ surface: "web", utmSource: "example", utmCampaign: "signup" }),
    );
    const initiation = await request(
      "/sign-in/social",
      {
        provider: providerId,
        callbackURL: `${origin}/app`,
        additionalData: {
          serverContext: { signupAttribution: { surface: "desktop", utmSource: "untrusted" } },
        },
      },
      undefined,
      {
        "x-rakazo-signup-surface": surface,
        cookie: `rakazo_signup_attribution=${originalAttribution}`,
      },
    );
    const authorization = new URL(((await initiation.json()) as { url: string }).url);
    const provider = (await auth.$context).socialProviders.find((item) => item.id === providerId)!;
    if (!provider.idToken || !("jwks" in provider.idToken)) throw new Error("Missing verifier");
    provider.idToken.jwks = async () => publicKey as never;
    provider.validateAuthorizationCode = async () => ({
      accessToken: "offline-token",
      tokenType: "Bearer",
      idToken: jwt({
        sub: "new-subject",
        email: providerId === "google" ? "new@gmail.com" : "new@icloud.com",
        email_verified: true,
        name: "Test",
        iss: providerId === "google" ? "https://accounts.google.com" : "https://appleid.apple.com",
        aud: providerId === "google" ? "offline-client" : "service",
        nonce: authorization.searchParams.get("nonce"),
      }),
    });
    // The returning browser sends no native header or attribution cookie.
    const response = await request(
      `/callback/${providerId}?code=offline-code&state=${authorization.searchParams.get("state")}`,
    );
    if (policy !== "open") {
      expect(response.headers.get("location")).toContain(
        policy === "closed" ? "error=REGISTRATION_CLOSED" : "error=EMAIL_NOT_ALLOWED",
      );
      expect(rows("user")).toHaveLength(0);
      expect(rows("account")).toHaveLength(0);
      expect(rows("session")).toHaveLength(0);
      return;
    }
    expect(response.headers.get("location")).toBe(`${origin}/app`);
    expect(rows("user")).toHaveLength(1);
    expect(rows("user")[0]).toMatchObject({
      signupSurface: surface,
      signupUtmSource: "example",
      signupUtmCampaign: "signup",
    });
  },
);
