import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { createApp } from "@rakazo/api/app";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { discardBotIntroRun } from "../discard-bot-intro.js";
import { sessionCookieHeader } from "../index.js";

type AppHandles = Awaited<ReturnType<typeof createApp>>;

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const origin = "http://127.0.0.1:5173";
const password = "test-password-123";

describe.skipIf(!databaseUrl)("bot access with an API key, through the composed app", () => {
  let dataDir: string;
  let handles: AppHandles;
  let owner: Awaited<ReturnType<typeof signUp>>;
  let botId: string;
  let otherBotId: string;
  let key: { id: string; key: string };

  async function signUp(name: string) {
    const response = await handles.app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ email: `${name}-${Date.now()}@example.test`, password, name }),
    });
    expect(response.status).toBeLessThan(400);
    const cookie = sessionCookieHeader(response);
    const call = async (procedure: string, json: unknown = {}) => {
      const answer = await handles.app.request(`/rpc/${procedure}`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin },
        body: JSON.stringify({ json }),
      });
      return { status: answer.status, body: ((await answer.json()) as { json: never }).json };
    };
    const createBot = async (botName: string) => {
      const created = await call("bots/create", {
        name: botName,
        title: "",
        description: "",
        instructions: "",
        notifyOnFinish: false,
      });
      const id = (created.body as { id: string }).id;
      await discardBotIntroRun(handles, cookie, id);
      return id;
    };
    const confirm = () =>
      handles.app.request("/api/auth/confirm-identity", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin },
        body: JSON.stringify({ password }),
      });
    return { call, createBot, confirm, cookie };
  }

  const api = (route: string, init: RequestInit = {}, bearer = key.key) =>
    handles.app.request(`/api/v1${route}`, {
      ...init,
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        ...init.headers,
      },
    });
  const chat = (model: string, content: string, stream = false) =>
    api("/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model, stream, messages: [{ role: "user", content }] }),
    });
  const mcp = (bearer?: string) =>
    handles.app.request("/api/mcp", {
      method: "POST",
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_bots", arguments: {} },
      }),
    });

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), "rakazo-bot-access-"));
    const { createApp } = await import("@rakazo/api/app");
    handles = await createApp({
      databaseUrl: databaseUrl!,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      webOrigin: origin,
      authUrl: origin,
    });
    owner = await signUp("owner");
    botId = await owner.createBot("Scout");
    otherBotId = await (await signUp("other")).createBot("Hidden");
  });

  afterAll(async () => {
    await handles?.stop();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  it("makes a key only after the person confirms it's them, and never lists it again", async () => {
    expect((await owner.call("apiKeys/create", { name: "script" })).status).toBe(403);
    expect((await owner.confirm()).status).toBe(200);
    const created = await owner.call("apiKeys/create", { name: "script" });
    expect(created.status).toBe(200);
    key = created.body as { id: string; key: string };
    expect(key.key).toMatch(/^rkz_/);
    expect(JSON.stringify((await owner.call("apiKeys/list")).body)).not.toContain(key.key);
  });

  it("never opens the app's own procedures with a key", async () => {
    const response = await handles.app.request("/rpc/me", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key.key}` },
      body: JSON.stringify({ json: {} }),
    });
    expect(response.status).toBe(401);
  });

  it("lists only the person's bots, and answers another person's bot as not found", async () => {
    const models = (await (await api("/models")).json()) as { data: Array<{ id: string }> };
    expect(models.data.map((model) => model.id)).toEqual([botId]);
    expect((await chat(otherBotId, "hi")).status).toBe(404);
  });

  it("runs a real turn for a chat completion, readable as a task", async () => {
    const completion = await chat("Scout", "Hello");
    expect(completion.status).toBe(200);
    expect(await completion.json()).toMatchObject({
      object: "chat.completion",
      choices: [{ message: { role: "assistant" }, finish_reason: "stop" }],
    });
    const taskId = completion.headers.get("x-rakazo-task-id")!;
    expect(await (await api(`/tasks/${taskId}`)).json()).toMatchObject({ status: "completed" });
  });

  it("puts an image sent without text in the bot's chat", async () => {
    // Over the 1 MiB a text request needs.
    const image = Buffer.concat([
      Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
      Buffer.alloc(1_500_000),
    ]);
    const url = `data:image/png;base64,${image.toString("base64")}`;
    const response = await api("/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: botId,
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }],
      }),
    });
    expect(response.status).toBe(200);
    const thread = await owner.call("threads/get", { botId });
    const messages = (thread.body as { messages: Array<{ role: string; blocks: unknown[] }> })
      .messages;
    expect(messages.filter((message) => message.role === "user").at(-1)?.blocks).toEqual([
      expect.objectContaining({ kind: "image", mimeType: "image/png" }),
    ]);
  });

  it("streams a turn as chunks ending in [DONE]", async () => {
    const streamed = await chat(botId, "Again", true);
    expect(streamed.headers.get("content-type")).toContain("text/event-stream");
    const events = (await streamed.text()).split("\n\n").filter(Boolean);
    expect(events.at(-1)).toBe("data: [DONE]");
    const chunks = events
      .slice(0, -1)
      .map((event) => JSON.parse(event.slice("data: ".length)) as { choices: unknown[] });
    expect(chunks.at(-1)?.choices[0]).toMatchObject({ finish_reason: "stop" });
  });

  it("serves the MCP tools with the key", async () => {
    const response = await mcp(key.key);
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain(botId);
  });

  it("keeps the API key challenge when an explicit MCP key is invalid", async () => {
    const response = await mcp("rkz_invalid_fixture_key");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe('Bearer realm="rakazo"');
  });

  async function connectMcpClient(account = owner) {
    const resource = `${origin}/api/mcp`;
    const discovery = await handles.app.request(`${origin}/.well-known/oauth-authorization-server`);
    const endpoints = (await discovery.json()) as {
      registration_endpoint: string;
      authorization_endpoint: string;
      token_endpoint: string;
    };
    const redirectUri = "https://client.example.test/callback";
    const registration = await handles.app.request(endpoints.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: "none" }),
    });
    expect(registration.status).toBe(201);
    const { client_id: clientId } = (await registration.json()) as { client_id: string };
    async function authorize({ omitResource = false } = {}) {
      const verifier = "v".repeat(43);
      const request = new URL(endpoints.authorization_endpoint);
      const resourceParameter: Record<string, string> = omitResource ? {} : { resource };
      request.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        ...resourceParameter,
        scope: "mcp:use offline_access",
        state: "test-state",
      }).toString();
      const authorize = await handles.app.request(request, { headers: { accept: "text/html" } });
      expect(authorize.status).toBe(302);
      const consent = new URL(authorize.headers.get("location")!);
      expect(consent.pathname).toBe("/mcp/connect");
      const approved = await account.call("mcpConsent", {
        accept: true,
        query: consent.search.slice(1),
      });
      expect(approved.status).toBe(200);
      const callback = new URL((approved.body as { url: string }).url);
      expect(callback.origin + callback.pathname).toBe(redirectUri);
      expect(callback.searchParams.get("state")).toBe("test-state");
      const code = callback.searchParams.get("code");
      expect(code).toBeTruthy();
      const exchange = await handles.app.request(endpoints.token_endpoint, {
        method: "POST",
        body: new URLSearchParams({
          client_id: clientId,
          grant_type: "authorization_code",
          redirect_uri: redirectUri,
          code: code!,
          code_verifier: verifier,
          ...resourceParameter,
        }),
      });
      expect(exchange.status).toBe(200);
      return (await exchange.json()) as { access_token: string; refresh_token: string };
    }
    return { clientId, authorize, tokenUrl: endpoints.token_endpoint, resource };
  }

  it("authorizes an MCP client with PKCE and restricts its token to MCP", async () => {
    const unauthorized = await mcp();
    expect(unauthorized.status).toBe(401);
    const metadataUrl = unauthorized.headers
      .get("www-authenticate")
      ?.match(/resource_metadata="([^"]+)"/)?.[1];
    expect(metadataUrl).toBe(`${origin}/.well-known/oauth-protected-resource/api/mcp`);
    const resourceMetadata = await handles.app.request(metadataUrl!);
    const resource = `${origin}/api/mcp`;
    expect(await resourceMetadata.json()).toMatchObject({
      authorization_servers: [origin],
      resource,
    });
    const { authorize } = await connectMcpClient();
    const { access_token: token } = await authorize();
    const list = await mcp(token);
    expect(list.status).toBe(200);
    const result = (await list.json()) as {
      result: { structuredContent: { bots: Array<{ id: string }> } };
    };
    expect(result.result.structuredContent.bots.map(({ id }) => id)).toEqual([botId]);
    expect((await api("/models", {}, token)).status).toBe(401);
  });

  it("binds omitted resource indicators to MCP through authorization and refresh", async () => {
    const { clientId, authorize, tokenUrl } = await connectMcpClient();
    const grant = await authorize({ omitResource: true });
    expect((await mcp(grant.access_token)).status).toBe(200);
    expect((await api("/models", {}, grant.access_token)).status).toBe(401);

    const refresh = await handles.app.request(tokenUrl, {
      method: "POST",
      body: new URLSearchParams({
        client_id: clientId,
        grant_type: "refresh_token",
        refresh_token: grant.refresh_token,
      }),
    });
    expect(refresh.status).toBe(200);
    const current = (await refresh.json()) as { access_token: string };
    expect((await mcp(current.access_token)).status).toBe(200);
  });

  it("keeps offline_access MCP clients working after browser sign-out until account-wide revocation", async () => {
    const offlineOwner = await signUp("mcp-offline");
    const { clientId, authorize, tokenUrl, resource } = await connectMcpClient(offlineOwner);
    const grant = await authorize();

    const signOut = await handles.app.request("/api/auth/sign-out", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: offlineOwner.cookie, origin },
      body: JSON.stringify({}),
    });
    expect(signOut.status).toBe(200);

    // Refresh after the browser session is gone, and retry the same refresh token within the overlap window.
    const refreshBody = new URLSearchParams({
      client_id: clientId,
      grant_type: "refresh_token",
      resource,
      refresh_token: grant.refresh_token,
    });
    const firstRefresh = await handles.app.request(tokenUrl, {
      method: "POST",
      body: refreshBody,
    });
    expect(firstRefresh.status).toBe(200);
    const refreshed = (await firstRefresh.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect((await mcp(refreshed.access_token)).status).toBe(200);

    const retryRefresh = await handles.app.request(tokenUrl, {
      method: "POST",
      body: refreshBody,
    });
    expect(retryRefresh.status).toBe(200);

    // Sign back in and revoke all sessions: MCP OAuth grants must be revoked too.
    const nextOwner = await signUp("mcp-revoke");
    const nextClient = await connectMcpClient(nextOwner);
    const nextGrant = await nextClient.authorize();
    expect((await mcp(nextGrant.access_token)).status).toBe(200);

    const revokeAll = await handles.app.request("/api/auth/revoke-sessions", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: nextOwner.cookie, origin },
      body: JSON.stringify({}),
    });
    expect(revokeAll.status).toBe(200);
    expect((await mcp(nextGrant.access_token)).status).toBe(401);
    const afterRevoke = await handles.app.request(nextClient.tokenUrl, {
      method: "POST",
      body: new URLSearchParams({
        client_id: nextClient.clientId,
        grant_type: "refresh_token",
        resource: nextClient.resource,
        refresh_token: nextGrant.refresh_token,
      }),
    });
    expect(afterRevoke.status).toBe(400);
  });

  it("keeps a disconnected client's credentials revoked after it is approved again", async () => {
    const { clientId, authorize, tokenUrl, resource } = await connectMcpClient();
    const old = await authorize();
    expect(old.refresh_token).toBeTruthy();
    expect((await owner.call("mcpClients/list")).body).toContainEqual({
      id: clientId,
      label: "client.example.test",
    });
    expect((await owner.call("mcpClients/disconnect", { id: clientId })).status).toBe(200);
    const current = await authorize();
    expect((await mcp(current.access_token)).status).toBe(200);
    expect((await mcp(old.access_token)).status).toBe(401);
    const refresh = await handles.app.request(tokenUrl, {
      method: "POST",
      body: new URLSearchParams({
        client_id: clientId,
        grant_type: "refresh_token",
        resource,
        refresh_token: old.refresh_token,
      }),
    });
    expect(refresh.status).toBe(400);
  });

  it("revokes an MCP client's refresh token, with and without a token type hint", async () => {
    const revocations = async (clientId: string) =>
      (
        await handles.prisma.oauthRefreshToken.findMany({
          where: { clientId },
          select: { revoked: true },
        })
      ).map((row) => row.revoked !== null);
    const revoked = async (token_type_hint?: string) => {
      const { clientId, authorize, tokenUrl, resource } = await connectMcpClient();
      const post = (url: string, params: Record<string, string>) =>
        handles.app.request(url, {
          method: "POST",
          body: new URLSearchParams({ client_id: clientId, ...params }),
        });
      const { refresh_token } = await authorize();
      expect(await revocations(clientId)).toEqual([false]);

      const response = await post(`${origin}/api/auth/oauth2/revoke`, {
        token: refresh_token,
        ...(token_type_hint ? { token_type_hint } : {}),
      });

      // RFC 7009 answers a revocation with an empty body.
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("");
      expect(await revocations(clientId)).toEqual([true]);
      const refreshed = await post(tokenUrl, {
        grant_type: "refresh_token",
        resource,
        refresh_token,
      });
      expect(refreshed.status).toBe(400);
    };

    await revoked("refresh_token");
    // Without a hint the endpoint tries the token as an access token, then as a refresh token.
    await revoked();
  });

  it("answers an MCP access token at the revocation endpoint with unsupported_token_type", async () => {
    const { clientId, authorize } = await connectMcpClient();
    const { access_token } = await authorize();

    const response = await handles.app.request(`${origin}/api/auth/oauth2/revoke`, {
      method: "POST",
      body: new URLSearchParams({
        client_id: clientId,
        token: access_token,
        token_type_hint: "access_token",
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "unsupported_token_type" });
  });

  it("limits signed-in MCP requests per account and client", async () => {
    const { authorize } = await connectMcpClient();
    const { access_token: token } = await authorize();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      const first = await Promise.all(Array.from({ length: 60 }, () => mcp(token)));
      expect(first.every((response) => response.status === 200)).toBe(true);
      const limited = await mcp(token);
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("checks access again when fetching a listed avatar", async () => {
    const id = await owner.createBot("Temporary");
    const models = (await (await api("/models")).json()) as {
      data: Array<{ id: string; avatar: string }>;
    };
    const { avatar } = models.data.find((model) => model.id === id)!;
    expect(avatar).toMatch(/^\/api\/v1\//);
    const headers = { authorization: `Bearer ${key.key}` };
    const image = await handles.app.request(avatar, { headers });
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("cache-control")).toBe("no-store");
    expect((await handles.app.request(avatar)).status).toBe(401);
    const photo =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    expect((await owner.call("bots/update", { botId: id, color: photo })).status).toBe(200);
    const updated = await handles.app.request(avatar, { headers });
    expect(updated.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await updated.arrayBuffer()).slice(0, 2)).toEqual(
      new Uint8Array([255, 216]),
    );

    const outsider = await signUp("outsider");
    await outsider.confirm();
    const created = await outsider.call("apiKeys/create", { name: "other" });
    expect(created.status).toBe(200);
    const otherKey = (created.body as { key: string }).key;
    const denied = await handles.app.request(avatar, {
      headers: { authorization: `Bearer ${otherKey}` },
    });
    expect(denied.status).toBe(404);
    expect((await owner.call("bots/archive", { botId: id })).status).toBe(200);
    expect((await handles.app.request(avatar, { headers })).status).toBe(404);
  });

  it("refuses a revoked key", async () => {
    expect((await owner.call("apiKeys/revoke", { id: key.id })).status).toBe(200);
    expect((await api("/models")).status).toBe(401);
  });

  it("refuses backchannel logout callbacks in MCP client registration", async () => {
    const response = await handles.app.request(`${origin}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://client.example.test/callback"],
        token_endpoint_auth_method: "none",
        backchannel_logout_uri: "https://client.example.test/logout",
      }),
    });
    expect(response.status).toBe(400);
  });

  it("prunes abandoned anonymous client registrations when a new client registers", async () => {
    const abandoned = await handles.prisma.oauthClient.create({
      data: {
        id: "abandoned-mcp-client",
        clientId: "abandoned-mcp-client-id",
        createdAt: new Date(0),
        redirectUris: ["https://client.example.test/callback"],
      },
    });
    const response = await handles.app.request(`${origin}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://client.example.test/callback"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(response.status).toBe(201);
    expect(await handles.prisma.oauthClient.findUnique({ where: { id: abandoned.id } })).toBeNull();
  });
});
