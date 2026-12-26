import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asSystem } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const origin = "http://127.0.0.1:5173";
const redirectUri = "https://client.example.test/callback";
const resource = `${origin}/api/mcp`;
const verifier = "v".repeat(43);

describe.skipIf(!databaseUrl)("MCP OAuth sign-in lifetime", () => {
  let handles: Awaited<ReturnType<typeof createApp>>;
  let dataDir: string;
  let users = 0;
  const sent: { text?: string }[] = [];

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "rakazo-mcp-oauth-"));
    handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      webOrigin: origin,
      authUrl: origin,
      email: {
        describe: () => ({
          id: "offline-email",
          contractVersion: "1",
          adapterVersion: "1",
          capabilities: { transactional: true },
        }),
        send: async (message) => {
          sent.push(message);
        },
      },
    });
  });

  afterAll(async () => {
    await handles.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    handles.app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", origin, ...headers },
      body: JSON.stringify(body),
    });
  const cookieOf = (response: Response) =>
    response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");

  /** A new account with one approved MCP client. */
  async function connect() {
    const account = {
      email: `mcp-session-${Date.now()}-${++users}@example.test`,
      password: "test-password-123",
    };
    const signup = await post("/api/auth/sign-up/email", { ...account, name: "MCP tester" });
    expect(signup.status).toBeLessThan(400);
    const cookie = cookieOf(signup);
    const registration = await post("/api/auth/oauth2/register", {
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    });
    const { client_id: clientId } = (await registration.json()) as { client_id: string };
    const authorize = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      scope: "mcp:use offline_access",
      resource,
      state: "test-state",
    });
    const authorization = await handles.app.request(`/api/auth/oauth2/authorize?${authorize}`, {
      headers: { accept: "text/html", cookie },
    });
    const consentUrl = new URL(authorization.headers.get("location")!, origin);
    const consent = await post(
      "/rpc/mcpConsent",
      { json: { accept: true, query: consentUrl.search.slice(1) } },
      { cookie },
    );
    const answer = ((await consent.json()) as { json: { url: string } }).json;

    const token = async (params: Record<string, string>) => {
      const response = await handles.app.request("/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: clientId, resource, ...params }).toString(),
      });
      const body = (await response.json()) as { access_token: string; refresh_token: string };
      return { status: response.status, ...body };
    };
    const tokens = await token({
      grant_type: "authorization_code",
      code: new URL(answer.url).searchParams.get("code")!,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    const refresh = (refreshToken: string) =>
      token({ grant_type: "refresh_token", refresh_token: refreshToken });
    return { ...account, cookie, tokens, refresh };
  }

  const initialize = async (accessToken: string) =>
    (
      await post(
        "/api/mcp",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          },
        },
        { authorization: `Bearer ${accessToken}`, accept: "application/json, text/event-stream" },
      )
    ).status;

  async function expireSessions(email: string) {
    const system = asSystem(handles.prisma);
    const user = await system.user.findUniqueOrThrow({ where: { email } });
    await system.session.updateMany({
      where: { userId: user.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
  }

  it("keeps a client signed in after its browser session expires", async () => {
    const client = await connect();
    expect(await initialize(client.tokens.access_token)).toBe(200);

    await expireSessions(client.email);
    expect(await initialize(client.tokens.access_token)).toBe(200);
    const second = await client.refresh(client.tokens.refresh_token);
    expect(await initialize(second.access_token)).toBe(200);
    // The rotated token no longer names a session.
    const third = await client.refresh(second.refresh_token);
    expect(await initialize(third.access_token)).toBe(200);
  });

  it("ends a client's access when the person signs out", async () => {
    const client = await connect();

    const signOut = await post("/api/auth/sign-out", {}, { cookie: client.cookie });
    expect(signOut.status).toBe(200);

    expect(await initialize(client.tokens.access_token)).toBe(401);
    expect((await client.refresh(client.tokens.refresh_token)).status).toBe(400);
  });

  it("ends access from an expired session when other devices are signed out", async () => {
    const client = await connect();
    await expireSessions(client.email);
    const second = await client.refresh(client.tokens.refresh_token);
    const signIn = await post("/api/auth/sign-in/email", {
      email: client.email,
      password: client.password,
    });

    const revoke = await post("/api/auth/revoke-other-sessions", {}, { cookie: cookieOf(signIn) });
    expect(revoke.status).toBe(200);

    expect(await initialize(second.access_token)).toBe(401);
    expect((await client.refresh(second.refresh_token)).status).toBe(400);
  });

  it("keeps access when an expired session is cleared away", async () => {
    const client = await connect();
    await expireSessions(client.email);
    const read = await handles.app.request("/api/auth/get-session", {
      headers: { cookie: client.cookie, origin },
    });
    expect(read.status).toBe(200);

    const second = await client.refresh(client.tokens.refresh_token);
    expect(await initialize(second.access_token)).toBe(200);
  });

  it("ends access when a password change signs out other devices", async () => {
    const client = await connect();
    await expireSessions(client.email);
    const signIn = await post("/api/auth/sign-in/email", {
      email: client.email,
      password: client.password,
    });

    const changed = await post(
      "/api/auth/change-password",
      {
        currentPassword: client.password,
        newPassword: "another-password-456",
        revokeOtherSessions: true,
      },
      { cookie: cookieOf(signIn) },
    );
    expect(changed.status).toBe(200);

    expect((await client.refresh(client.tokens.refresh_token)).status).toBe(400);
  });

  it("ends a squatter's access when the mailbox owner claims the account", async () => {
    const squatter = await connect();
    await post("/api/auth/email-otp/send-verification-otp", {
      email: squatter.email,
      type: "sign-in",
    });
    await expect.poll(() => sent.at(-1)?.text).toMatch(/\b\d{6}\b/);
    const claimed = await post("/api/auth/sign-in/email-otp", {
      email: squatter.email,
      otp: sent.at(-1)!.text!.match(/\b\d{6}\b/)![0],
    });
    expect(claimed.status).toBe(200);

    expect(await initialize(squatter.tokens.access_token)).toBe(401);
    expect((await squatter.refresh(squatter.tokens.refresh_token)).status).toBe(400);
  });
});
