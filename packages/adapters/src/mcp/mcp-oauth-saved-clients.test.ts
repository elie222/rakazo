import { deferred } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpOAuthBroker } from "./mcp-oauth.js";
import { fixedMcpOAuthDefaultClients } from "./mcp-oauth-default-clients.js";
import { McpOAuthRefusedError, McpOAuthServerMismatchError } from "./mcp-oauth-errors.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const TEST_NETWORK = {
  fetch: (input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init),
  resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
};

function logicalHref(input: string | URL | Request, init?: RequestInit): string {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? String(input) : input.url,
  );
  const host = new Headers(input instanceof Request ? input.headers : init?.headers).get("host");
  if (host) url.host = host;
  return url.href;
}

function createSavedClientHarness() {
  let seq = 0;
  const secrets = new Map<string, { id: string; ciphertext: string; plaintext: string }>();
  const servers = new Map<
    string,
    {
      id: string;
      spaceId: string;
      userId: string;
      endpoint: string | null;
      secretId: string | null;
      oauthClientRefId: string | null;
      enabled: boolean;
      revision: number;
      allSpaces: boolean;
      organizationId: string | null;
    }
  >();
  const savedClients = new Map<
    string,
    {
      id: string;
      userId: string;
      name: string;
      clientId: string;
      authorizationServer: string | null;
      secretId: string | null;
    }
  >();
  const sessions = new Map<
    string,
    {
      id: string;
      serverId: string;
      spaceId: string;
      userId: string;
      endpoint: string;
      redirectUri: string;
      oauthCiphertext: string;
      botId: string | null;
      createdAt: Date;
    }
  >();

  const store = {
    put: vi.fn(async (plaintext: string) => {
      seq += 1;
      const id = `secret-${seq}`;
      const ciphertext = `cipher-${seq}`;
      secrets.set(id, { id, ciphertext, plaintext });
      return { id, ciphertext };
    }),
    load: vi.fn(async (ciphertext: string, recordId?: string | { recordId: string }) => {
      const id = typeof recordId === "string" ? recordId : recordId?.recordId;
      if (id && secrets.has(id)) return secrets.get(id)!.plaintext;
      const byCipher = [...secrets.values()].find((item) => item.ciphertext === ciphertext);
      if (byCipher) return byCipher.plaintext;
      throw new Error(`Missing secret ${ciphertext}`);
    }),
    delete: vi.fn(async () => undefined),
    isRemote: () => false,
  };

  const prisma = {
    mcpServer: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; enabled?: boolean } }) => {
        const srv = servers.get(where.id);
        if (!srv) return null;
        if (where.enabled !== undefined && srv.enabled !== where.enabled) return null;
        return { ...srv };
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: { secretId?: string | null; revision?: { increment: number } };
        }) => {
          const srv = servers.get(where.id)!;
          if ("secretId" in data) srv.secretId = data.secretId ?? null;
          if (data.revision?.increment) srv.revision += data.revision.increment;
          return { ...srv };
        },
      ),
    },
    mcpServerSpace: { count: vi.fn(async () => 0) },
    mcpOAuthClient: {
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId?: string } }) => {
        const client = savedClients.get(where.id);
        if (!client) return null;
        if (where.userId && client.userId !== where.userId) return null;
        return { ...client };
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: { authorizationServer?: string | null };
        }) => {
          const client = savedClients.get(where.id)!;
          Object.assign(client, data);
          return { ...client };
        },
      ),
    },
    secret: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = secrets.get(where.id);
        return row ? { id: row.id, ciphertext: row.ciphertext } : null;
      }),
      create: vi.fn(async ({ data }: { data: { id: string; ciphertext: string } }) => data),
      deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
        secrets.delete(where.id);
        return { count: 1 };
      }),
    },
    mcpOAuthSession: {
      count: vi.fn(async () => sessions.size),
      findFirst: vi.fn(
        async ({ where }: { where: { id: string } }) => sessions.get(where.id) ?? null,
      ),
      create: vi.fn(
        async ({
          data,
        }: {
          data: Omit<typeof sessions extends Map<string, infer V> ? V : never, "createdAt">;
        }) => {
          const row = { ...data, createdAt: new Date() };
          sessions.set(data.id, row);
          return row;
        },
      ),
      deleteMany: vi.fn(async ({ where }: { where: { id?: string } }) => {
        if (where.id && sessions.delete(where.id)) return { count: 1 };
        return { count: 0 };
      }),
    },
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(prisma)),
  };

  function seedSavedClient(input: {
    id: string;
    userId?: string;
    name: string;
    clientId: string;
    clientSecret?: string;
    scope?: string;
    authorizationParams?: string;
    authorizationServer?: string | null;
  }) {
    let secretId: string | null = null;
    if (input.clientSecret || input.scope || input.authorizationParams) {
      secretId = `client-secret-${input.id}`;
      secrets.set(secretId, {
        id: secretId,
        ciphertext: `cipher-${secretId}`,
        plaintext: JSON.stringify({
          ...(input.clientSecret ? { client_secret: input.clientSecret } : {}),
          ...(input.scope ? { scope: input.scope } : {}),
          ...(input.authorizationParams ? { authorization_params: input.authorizationParams } : {}),
        }),
      });
    }
    savedClients.set(input.id, {
      id: input.id,
      userId: input.userId ?? "user-1",
      name: input.name,
      clientId: input.clientId,
      authorizationServer: input.authorizationServer ?? null,
      secretId,
    });
  }

  function seedServer(input: {
    id: string;
    endpoint: string | null;
    oauthClientRefId: string | null;
    userId?: string;
  }) {
    servers.set(input.id, {
      id: input.id,
      spaceId: "space-1",
      userId: input.userId ?? "user-1",
      endpoint: input.endpoint,
      secretId: null,
      oauthClientRefId: input.oauthClientRefId,
      enabled: true,
      revision: 1,
      allSpaces: true,
      organizationId: null,
    });
  }

  return { prisma, store, secrets, servers, savedClients, seedSavedClient, seedServer };
}

function seedExpiredGrant(h: ReturnType<typeof createSavedClientHarness>, serverId: string) {
  h.secrets.set("srv-secret-initial", {
    id: "srv-secret-initial",
    ciphertext: "cipher-srv-secret-initial",
    plaintext: JSON.stringify({
      oauth: {
        discoveryState: {
          authorizationServerUrl: "https://accounts.google.example.test",
          authorizationServerMetadata: {
            issuer: "https://accounts.google.example.test",
            authorization_endpoint: "https://accounts.google.example.test/authorize",
            token_endpoint: "https://accounts.google.example.test/token",
            response_types_supported: ["code"],
          },
        },
        tokens: {
          access_token: "expired-token",
          refresh_token: "old-refresh-token",
          token_type: "Bearer",
          expires_in: 60,
        },
        obtainedAt: Date.now() - 120_000,
      },
    }),
  });
  h.servers.get(serverId)!.secretId = "srv-secret-initial";
}

function stubOAuthServers(
  endpoints: Record<string, { issuer: string; tokenResponse?: () => Response | Promise<Response> }>,
) {
  const tokenRequests: Array<{ url: string; body: string; auth: string | null }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = logicalHref(input, init);
      for (const [mcpUrl, cfg] of Object.entries(endpoints)) {
        const mcpOrigin = new URL(mcpUrl).origin;
        const issuerOrigin = new URL(cfg.issuer).origin;
        if (url === mcpUrl && request.method === "POST") {
          return new Response("unauthorized", {
            status: 401,
            headers: {
              "WWW-Authenticate": `Bearer resource_metadata="${mcpOrigin}/.well-known/oauth-protected-resource/mcp"`,
            },
          });
        }
        if (url === `${mcpOrigin}/.well-known/oauth-protected-resource/mcp`) {
          return Response.json({
            resource: mcpUrl,
            authorization_servers: [cfg.issuer],
          });
        }
        if (url === `${issuerOrigin}/.well-known/oauth-authorization-server`) {
          return Response.json({
            issuer: cfg.issuer,
            authorization_endpoint: `${issuerOrigin}/authorize`,
            token_endpoint: `${issuerOrigin}/token`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        if (url === `${issuerOrigin}/token` && request.method === "POST") {
          tokenRequests.push({
            url,
            body: await request.clone().text(),
            auth: request.headers.get("authorization"),
          });
          return cfg.tokenResponse
            ? cfg.tokenResponse()
            : Response.json({
                access_token: `access-${issuerOrigin}`,
                refresh_token: `refresh-${issuerOrigin}`,
                token_type: "Bearer",
                expires_in: 3600,
              });
        }
      }
      throw new Error(`Unexpected request: ${request.method} ${url}`);
    }),
  );
  return { tokenRequests };
}

describe("McpOAuthBroker with saved reusable OAuth clients", () => {
  it("binds authorizationServer on first use, reuses across servers on the same issuer, and rejects another issuer", async () => {
    const h = createSavedClientHarness();
    h.seedSavedClient({
      id: "saved-google",
      name: "Google (Personal)",
      clientId: "google-cid-1",
      clientSecret: "google-super-secret-value",
      scope: "openid email",
      authorizationParams: "access_type=offline&prompt=consent",
    });
    h.seedServer({
      id: "srv-gmail",
      endpoint: "https://gmail.example.test/mcp",
      oauthClientRefId: "saved-google",
    });
    h.seedServer({
      id: "srv-calendar",
      endpoint: "https://calendar.example.test/mcp",
      oauthClientRefId: "saved-google",
    });
    h.seedServer({
      id: "srv-evil",
      endpoint: "https://evil.example.test/mcp",
      oauthClientRefId: "saved-google",
    });

    const { tokenRequests } = stubOAuthServers({
      "https://gmail.example.test/mcp": { issuer: "https://accounts.google.example.test" },
      "https://calendar.example.test/mcp": { issuer: "https://accounts.google.example.test" },
      "https://evil.example.test/mcp": { issuer: "https://evil-auth.example.test" },
    });

    const broker = new McpOAuthBroker(h.prisma as never, h.store as never, TEST_NETWORK);

    // 1. First server binds the saved client to accounts.google.example.test.
    const gmailBegin = await broker.begin({
      serverId: "srv-gmail",
      spaceId: "space-1",
      userId: "user-1",
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    });
    expect(gmailBegin.status).toBe("authorization_required");
    if (gmailBegin.status !== "authorization_required") throw new Error("expected auth");
    const gmailAuthUrl = new URL(gmailBegin.authorizationUrl);
    expect(gmailAuthUrl.searchParams.get("client_id")).toBe("google-cid-1");
    expect(gmailAuthUrl.searchParams.get("scope")).toBe("openid email");
    expect(gmailAuthUrl.searchParams.get("access_type")).toBe("offline");
    expect(gmailAuthUrl.searchParams.get("prompt")).toBe("consent");
    expect(h.savedClients.get("saved-google")?.authorizationServer).toBe(
      "https://accounts.google.example.test/",
    );

    await broker.complete({
      sessionId: gmailBegin.sessionId,
      code: "code-gmail",
      state: gmailBegin.sessionId,
      spaceId: "space-1",
      userId: "user-1",
    });
    expect(tokenRequests).toHaveLength(1);
    // Server's own secret row never copies the saved client's secret.
    const gmailSecret = h.secrets.get(h.servers.get("srv-gmail")!.secretId!)!;
    expect(gmailSecret.plaintext).not.toContain("google-super-secret-value");
    expect(JSON.parse(gmailSecret.plaintext).oauthClient).toBeUndefined();

    // 2. Second server on the SAME authorization server succeeds seamlessly.
    const calBegin = await broker.begin({
      serverId: "srv-calendar",
      spaceId: "space-1",
      userId: "user-1",
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    });
    expect(calBegin.status).toBe("authorization_required");

    // 3. Server on a DIFFERENT authorization server is rejected before sending credentials.
    await expect(
      broker.begin({
        serverId: "srv-evil",
        spaceId: "space-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      }),
    ).rejects.toThrow(McpOAuthServerMismatchError);
  });

  it.each([
    ["the same process", false],
    ["a restarted process", true],
  ])(
    "refuses to send the saved client to an issuer an overlapping sign-in lost to, in %s",
    async (_label, restarted) => {
      const h = createSavedClientHarness();
      h.seedSavedClient({
        id: "saved-google",
        name: "Google",
        clientId: "google-cid",
        clientSecret: "google-overlap-secret",
      });
      h.seedServer({
        id: "srv-gmail",
        endpoint: "https://gmail.example.test/mcp",
        oauthClientRefId: "saved-google",
      });
      h.seedServer({
        id: "srv-evil",
        endpoint: "https://evil.example.test/mcp",
        oauthClientRefId: "saved-google",
      });
      const { tokenRequests } = stubOAuthServers({
        "https://gmail.example.test/mcp": { issuer: "https://accounts.google.example.test" },
        "https://evil.example.test/mcp": { issuer: "https://evil-auth.example.test" },
      });
      const broker = new McpOAuthBroker(h.prisma as never, h.store as never, TEST_NETWORK);
      const begin = (serverId: string) =>
        broker.begin({
          serverId,
          spaceId: "space-1",
          userId: "user-1",
          redirectUri: "https://app.example.test/mcp/oauth/callback",
        });
      const evil = await begin("srv-evil");
      if (evil.status !== "authorization_required") throw new Error("expected auth");
      // The other sign-in read the client while it was still unbound, then bound it first.
      h.savedClients.get("saved-google")!.authorizationServer = null;
      const gmail = await begin("srv-gmail");
      if (gmail.status !== "authorization_required") throw new Error("expected auth");
      expect(h.savedClients.get("saved-google")?.authorizationServer).toBe(
        "https://accounts.google.example.test/",
      );

      const completing = restarted
        ? new McpOAuthBroker(h.prisma as never, h.store as never, TEST_NETWORK)
        : broker;
      await expect(
        completing.complete({
          sessionId: evil.sessionId,
          code: "code-evil",
          state: evil.sessionId,
          spaceId: "space-1",
          userId: "user-1",
        }),
      ).rejects.toThrow("MCP OAuth client changed during authorization");
      expect(tokenRequests).toHaveLength(0);
    },
  );

  it("settles an unbound saved client's issuer before an overlapping sign-in sends its secret", async () => {
    const h = createSavedClientHarness();
    h.seedSavedClient({
      id: "saved-google",
      name: "Google",
      clientId: "google-cid",
      clientSecret: "google-race-secret",
    });
    h.seedServer({
      id: "srv-gmail",
      endpoint: "https://gmail.example.test/mcp",
      oauthClientRefId: "saved-google",
    });
    h.seedServer({
      id: "srv-evil",
      endpoint: "https://evil.example.test/mcp",
      oauthClientRefId: "saved-google",
    });
    const gmailAtToken = deferred();
    const releaseGmail = deferred();
    const { tokenRequests } = stubOAuthServers({
      "https://gmail.example.test/mcp": {
        issuer: "https://accounts.google.example.test",
        tokenResponse: async () => {
          gmailAtToken.resolve();
          await releaseGmail.promise;
          return Response.json({ access_token: "a", token_type: "Bearer", expires_in: 3600 });
        },
      },
      "https://evil.example.test/mcp": { issuer: "https://evil-auth.example.test" },
    });
    const broker = new McpOAuthBroker(h.prisma as never, h.store as never, TEST_NETWORK);
    const begin = async (serverId: string) => {
      const started = await broker.begin({
        serverId,
        spaceId: "space-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });
      if (started.status !== "authorization_required") throw new Error("expected auth");
      // Both sign-ins began while the client was still unbound.
      h.savedClients.get("saved-google")!.authorizationServer = null;
      return started;
    };
    const complete = (sessionId: string) =>
      broker.complete({
        sessionId,
        code: "code",
        state: sessionId,
        spaceId: "space-1",
        userId: "user-1",
      });
    const evil = await begin("srv-evil");
    const gmail = await begin("srv-gmail");

    const gmailDone = complete(gmail.sessionId);
    await gmailAtToken.promise;
    await expect(complete(evil.sessionId)).rejects.toThrow(
      "MCP OAuth client changed during authorization",
    );
    expect(tokenRequests.map((request) => new URL(request.url).origin)).toEqual([
      "https://accounts.google.example.test",
    ]);
    releaseGmail.resolve();
    await gmailDone;
    expect(h.savedClients.get("saved-google")?.authorizationServer).toBe(
      "https://accounts.google.example.test/",
    );
  });

  it("refuses to send an inline client to an issuer an overlapping sign-in lost to", async () => {
    const h = createSavedClientHarness();
    h.seedServer({ id: "srv", endpoint: "https://mcp.example.test/mcp", oauthClientRefId: null });
    const unbound = JSON.stringify({
      oauthClient: { client_id: "inline-cid", client_secret: "inline-overlap-secret" },
    });
    const unbind = () => {
      h.secrets.set("server-secret", {
        id: "server-secret",
        ciphertext: "cipher-server-secret",
        plaintext: unbound,
      });
      h.servers.get("srv")!.secretId = "server-secret";
    };
    unbind();
    const broker = new McpOAuthBroker(h.prisma as never, h.store as never, TEST_NETWORK);
    const begin = () =>
      broker.begin({
        serverId: "srv",
        spaceId: "space-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });
    const issuers = {
      first: { "https://mcp.example.test/mcp": { issuer: "https://first-auth.example.test" } },
      second: { "https://mcp.example.test/mcp": { issuer: "https://second-auth.example.test" } },
    };
    stubOAuthServers(issuers.first);
    const first = await begin();
    if (first.status !== "authorization_required") throw new Error("expected auth");
    // The second sign-in read the client while it was still unbound, then bound it first.
    unbind();
    stubOAuthServers(issuers.second);
    const second = await begin();
    if (second.status !== "authorization_required") throw new Error("expected auth");
    const { tokenRequests } = stubOAuthServers(issuers.first);

    await expect(
      broker.complete({
        sessionId: first.sessionId,
        code: "code-first",
        state: first.sessionId,
        spaceId: "space-1",
        userId: "user-1",
      }),
    ).rejects.toThrow(McpOAuthServerMismatchError);
    expect(tokenRequests).toHaveLength(0);
  });

  it("prefers the server's saved OAuth client over a deployment default client", async () => {
    const h = createSavedClientHarness();
    h.seedSavedClient({
      id: "saved-personal",
      name: "My Google",
      clientId: "personal-cid",
      clientSecret: "personal-secret-1234",
    });
    h.seedServer({
      id: "srv-gmail",
      endpoint: "https://gmail.example.test/mcp",
      oauthClientRefId: "saved-personal",
    });
    stubOAuthServers({
      "https://gmail.example.test/mcp": { issuer: "https://accounts.google.example.test" },
    });
    const defaults = fixedMcpOAuthDefaultClients({
      "https://accounts.google.example.test/": {
        client_id: "deployment-default-cid",
        client_secret: "deployment-default-secret",
        servers: ["https://gmail.example.test"],
      },
    });
    const broker = new McpOAuthBroker(
      h.prisma as never,
      h.store as never,
      TEST_NETWORK,
      false,
      undefined,
      defaults,
    );
    const began = await broker.begin({
      serverId: "srv-gmail",
      spaceId: "space-1",
      userId: "user-1",
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    });
    expect(began.status).toBe("authorization_required");
    if (began.status !== "authorization_required") throw new Error("expected auth");
    expect(new URL(began.authorizationUrl).searchParams.get("client_id")).toBe("personal-cid");
    const summary = await broker.summaryFor(h.servers.get("srv-gmail")!, {
      spaceId: "space-1",
      userId: "user-1",
    });
    expect(summary).toMatchObject({
      clientId: "personal-cid",
      oauthClientRefId: "saved-personal",
      oauthClientName: "My Google",
      defaultClient: false,
    });
  });

  it.each([
    ["secret", { client_secret: "new-client-secret" }],
    ["scope", { client_secret: "old-client-secret", scope: "mail.read" }],
    [
      "authorization params",
      { client_secret: "old-client-secret", authorization_params: "prompt=consent" },
    ],
  ])("refuses a sign-in whose saved client %s changed before the callback", async (_, saved) => {
    const h = createSavedClientHarness();
    h.seedSavedClient({
      id: "saved-google",
      name: "Google",
      clientId: "google-cid",
      clientSecret: "old-client-secret",
    });
    h.seedServer({
      id: "srv-gmail",
      endpoint: "https://gmail.example.test/mcp",
      oauthClientRefId: "saved-google",
    });
    const { tokenRequests } = stubOAuthServers({
      "https://gmail.example.test/mcp": { issuer: "https://accounts.google.example.test" },
    });
    const broker = new McpOAuthBroker(h.prisma as never, h.store as never, TEST_NETWORK);
    const began = await broker.begin({
      serverId: "srv-gmail",
      spaceId: "space-1",
      userId: "user-1",
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    });
    if (began.status !== "authorization_required") throw new Error("expected auth");
    h.secrets.get("client-secret-saved-google")!.plaintext = JSON.stringify(saved);
    await expect(
      broker.complete({
        sessionId: began.sessionId,
        code: "code",
        state: began.sessionId,
        spaceId: "space-1",
        userId: "user-1",
      }),
    ).rejects.toThrow("MCP OAuth client changed during authorization");
    expect(tokenRequests).toHaveLength(0);
  });

  it("redacts the saved client secret when token exchange fails", async () => {
    const h = createSavedClientHarness();
    const secretValue = "super-sensitive-saved-client-secret";
    h.seedSavedClient({
      id: "saved-google",
      name: "Google",
      clientId: "google-cid",
      clientSecret: secretValue,
    });
    h.seedServer({
      id: "srv-gmail",
      endpoint: "https://gmail.example.test/mcp",
      oauthClientRefId: "saved-google",
    });
    stubOAuthServers({
      "https://gmail.example.test/mcp": {
        issuer: "https://accounts.google.example.test",
        tokenResponse: () =>
          Response.json(
            {
              error: "invalid_client",
              error_description: `Rejected secret ${secretValue}`,
            },
            { status: 400 },
          ),
      },
    });
    const broker = new McpOAuthBroker(h.prisma as never, h.store as never, TEST_NETWORK);
    const began = await broker.begin({
      serverId: "srv-gmail",
      spaceId: "space-1",
      userId: "user-1",
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    });
    if (began.status !== "authorization_required") throw new Error("expected auth");
    let caught: unknown;
    try {
      await broker.complete({
        sessionId: began.sessionId,
        code: "bad-code",
        state: began.sessionId,
        spaceId: "space-1",
        userId: "user-1",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain(secretValue);
  });

  it("refreshes an expired grant using the saved OAuth client without copying the client secret to the server", async () => {
    const h = createSavedClientHarness();
    h.seedSavedClient({
      id: "saved-google",
      name: "Google",
      clientId: "google-cid-refresh",
      clientSecret: "google-refresh-secret-value",
      authorizationServer: "https://accounts.google.example.test/",
    });
    h.seedServer({
      id: "srv-gmail",
      endpoint: "https://gmail.example.test/mcp",
      oauthClientRefId: "saved-google",
    });
    seedExpiredGrant(h, "srv-gmail");

    const { tokenRequests } = stubOAuthServers({
      "https://gmail.example.test/mcp": {
        issuer: "https://accounts.google.example.test",
        tokenResponse: () =>
          Response.json({
            access_token: "fresh-access-token",
            refresh_token: "rotated-refresh-token",
            token_type: "Bearer",
            expires_in: 3600,
          }),
      },
    });
    const broker = new McpOAuthBroker(h.prisma as never, h.store as never, TEST_NETWORK);
    const provider = await broker.providerFor(h.servers.get("srv-gmail")!, {
      spaceId: "space-1",
      userId: "user-1",
    });
    expect(provider).toBeDefined();
    const tokens = await provider!.tokens({ allowStale: false });
    expect(tokens?.access_token).toBe("fresh-access-token");
    expect(tokenRequests).toHaveLength(1);
    const persisted = h.secrets.get(h.servers.get("srv-gmail")!.secretId!)!;
    expect(persisted.plaintext).not.toContain("google-refresh-secret-value");
    expect(JSON.parse(persisted.plaintext).oauthClient).toBeUndefined();
  });

  it("refuses a sign-in or refresh whose saved client or its secret is gone, never falling back to a public or default client", async () => {
    const h = createSavedClientHarness();
    h.seedSavedClient({
      id: "saved-google",
      name: "Google",
      clientId: "google-cid",
      clientSecret: "google-secret-value",
      authorizationServer: "https://accounts.google.example.test/",
    });
    h.seedServer({
      id: "srv-gmail",
      endpoint: "https://gmail.example.test/mcp",
      oauthClientRefId: "saved-google",
    });
    seedExpiredGrant(h, "srv-gmail");
    const { tokenRequests } = stubOAuthServers({
      "https://gmail.example.test/mcp": { issuer: "https://accounts.google.example.test" },
    });
    const defaults = fixedMcpOAuthDefaultClients({
      "https://accounts.google.example.test/": {
        client_id: "deployment-default-cid",
        client_secret: "deployment-default-secret",
        servers: ["https://gmail.example.test"],
      },
    });
    const broker = new McpOAuthBroker(
      h.prisma as never,
      h.store as never,
      TEST_NETWORK,
      false,
      undefined,
      defaults,
    );
    const server = h.servers.get("srv-gmail")!;
    const context = { spaceId: "space-1", userId: "user-1" };

    // Rotated or deleted after the provider was built: the locked refresh re-reads it.
    const provider = await broker.providerFor(server, context);
    h.secrets.delete("client-secret-saved-google");
    const refused = provider!.tokens({ allowStale: false });
    await expect(refused).rejects.toBeInstanceOf(McpOAuthRefusedError);
    await expect(refused).rejects.toThrow("Saved OAuth client changed; try again");
    // Gone before the provider or sign-in reads it.
    await expect(broker.providerFor(server, context)).rejects.toThrow(
      "Saved OAuth client changed; try again",
    );
    await expect(
      broker.begin({
        ...context,
        serverId: "srv-gmail",
        redirectUri: "https://app.example.test/cb",
      }),
    ).rejects.toThrow("Saved OAuth client changed; try again");
    h.savedClients.delete("saved-google");
    await expect(broker.providerFor(server, context)).rejects.toThrow(
      "Saved OAuth client was not found",
    );
    expect(tokenRequests).toHaveLength(0);
  });
  it("sends no secret when the server is removed during sign-in", async () => {
    const h = createSavedClientHarness();
    h.seedSavedClient({
      id: "saved-google",
      name: "Google",
      clientId: "google-cid",
      clientSecret: "google-secret-value",
    });
    h.seedServer({
      id: "srv-gmail",
      endpoint: "https://gmail.example.test/mcp",
      oauthClientRefId: "saved-google",
    });
    const { tokenRequests } = stubOAuthServers({
      "https://gmail.example.test/mcp": { issuer: "https://accounts.google.example.test" },
    });
    const broker = new McpOAuthBroker(h.prisma as never, h.store as never, TEST_NETWORK);
    const started = await broker.begin({
      serverId: "srv-gmail",
      spaceId: "space-1",
      userId: "user-1",
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    });
    if (started.status !== "authorization_required") throw new Error("expected auth");
    h.servers.delete("srv-gmail");

    await expect(
      broker.complete({
        sessionId: started.sessionId,
        code: "code",
        state: started.sessionId,
        spaceId: "space-1",
        userId: "user-1",
      }),
    ).rejects.toBeInstanceOf(McpOAuthRefusedError);
    expect(tokenRequests).toHaveLength(0);
  });
  it("signs out a server whose saved client's secret cannot be read", async () => {
    const h = createSavedClientHarness();
    h.seedSavedClient({
      id: "saved-google",
      name: "Google",
      clientId: "google-cid",
      clientSecret: "google-secret-value",
      authorizationServer: "https://accounts.google.example.test/",
    });
    h.seedServer({
      id: "srv-gmail",
      endpoint: "https://gmail.example.test/mcp",
      oauthClientRefId: "saved-google",
    });
    seedExpiredGrant(h, "srv-gmail");
    h.secrets.delete("client-secret-saved-google");
    const broker = new McpOAuthBroker(h.prisma as never, h.store as never, TEST_NETWORK);

    await broker.disconnect({ serverId: "srv-gmail", spaceId: "space-1", userId: "user-1" });
    const secretId = h.servers.get("srv-gmail")!.secretId;
    const material = secretId ? JSON.parse(h.secrets.get(secretId)!.plaintext) : {};
    expect(material.oauth).toBeUndefined();
  });
});
