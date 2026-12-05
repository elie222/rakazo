import { createHash, randomUUID } from "node:crypto";
import { createRouterClient } from "@orpc/server";
import {
  EncryptedSecretStore,
  McpConnector,
  McpOAuthBroker,
  withSecretPersistence,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createDb, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { RouterDeps } from "../../router.js";
import { createRouter } from "../../router.js";
import type { McpServerGroupConfig } from "./mcp-server-groups.js";
import { parseMcpServerGroups } from "./mcp-server-groups.js";

const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);

const CLIENT_SECRET = "fake-client-secret-never-shown";
const WEB_ORIGIN = "http://localhost:5173";
const ISSUER = "https://auth.example.test";
const MCP_ORIGIN = "https://mcp.example.test";

/** The address a request was meant for: the safe fetch connects to a resolved IP with a Host header. */
function logicalUrl(request: Request): URL {
  const url = new URL(request.url);
  const host = request.headers.get("host");
  if (host) url.host = host;
  return url;
}

const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
  Response.json(value, { status, headers });

/** A local authorization server: PKCE code flow, rotating refresh tokens, one client. */
function fakeIssuer(clientId: string) {
  const codes = new Map<
    string,
    { challenge: string; redirectUri: string; subject: string; scope: string }
  >();
  const refreshTokens = new Map<string, string>();
  const accessTokens = new Map<string, string>();
  const state = {
    requests: [] as string[],
    codeExchanges: 0,
    refreshes: 0,
    lastScope: "",
    issued: new Map<string, number>(),
  };
  const issue = (subject: string, scope: string) => {
    const n = (state.issued.get(subject) ?? 0) + 1;
    state.issued.set(subject, n);
    const access = `access-${subject}-${n}`;
    const refresh = `refresh-${subject}-${n}`;
    accessTokens.set(access, subject);
    refreshTokens.set(refresh, subject);
    return {
      access_token: access,
      refresh_token: refresh,
      token_type: "Bearer",
      expires_in: 3600,
      scope,
    };
  };
  const handle = async (request: Request, url: URL): Promise<Response> => {
    state.requests.push(`${request.method} ${url.pathname}`);
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return json(200, {
        issuer: `${ISSUER}/`,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
      });
    if (url.pathname !== "/token") return json(404, { error: "not_found" });
    const form = new URLSearchParams(await request.text());
    if (form.get("client_id") !== clientId || form.get("client_secret") !== CLIENT_SECRET)
      return json(401, { error: "invalid_client" });
    if (form.get("grant_type") === "authorization_code") {
      const code = codes.get(form.get("code") ?? "");
      const verifier = form.get("code_verifier") ?? "";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (!code || code.challenge !== challenge || code.redirectUri !== form.get("redirect_uri"))
        return json(400, { error: "invalid_grant" });
      codes.delete(form.get("code") ?? "");
      state.codeExchanges += 1;
      return json(200, issue(code.subject, code.scope));
    }
    if (form.get("grant_type") === "refresh_token") {
      const subject = refreshTokens.get(form.get("refresh_token") ?? "");
      // Rotating: a refresh token works once, so a copy that diverges is refused.
      if (!subject) return json(400, { error: "invalid_grant" });
      refreshTokens.delete(form.get("refresh_token") ?? "");
      state.refreshes += 1;
      return json(200, issue(subject, state.lastScope));
    }
    return json(400, { error: "unsupported_grant_type" });
  };
  return {
    state,
    handle,
    isValidAccess: (token: string) => accessTokens.has(token),
    /** What the person's browser does at the authorization URL: approve and get a code back. */
    approve(authorizationUrl: string, subject: string): { code: string; params: URLSearchParams } {
      const params = new URL(authorizationUrl).searchParams;
      const code = `code-${randomUUID()}`;
      state.lastScope = params.get("scope") ?? "";
      codes.set(code, {
        challenge: params.get("code_challenge") ?? "",
        redirectUri: params.get("redirect_uri") ?? "",
        subject,
        scope: state.lastScope,
      });
      return { code, params };
    },
  };
}

/** Local MCP servers that answer only to a bearer token the issuer gave out. */
function fakeMcpServers(isValidAccess: (token: string) => boolean) {
  const seen: Array<{ path: string; token: string }> = [];
  const handle = async (request: Request, url: URL): Promise<Response> => {
    const metadataPrefix = "/.well-known/oauth-protected-resource";
    if (url.pathname.startsWith(metadataPrefix)) {
      const path = url.pathname.slice(metadataPrefix.length);
      return json(200, {
        resource: `${MCP_ORIGIN}${path}`,
        // A server that signs in somewhere else than its group's issuer.
        authorization_servers: [
          path.startsWith("/rogue") ? "https://elsewhere.example.test/" : ISSUER,
        ],
      });
    }
    const token = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    if (!isValidAccess(token))
      return json(
        401,
        { error: "unauthorized" },
        {
          "www-authenticate": `Bearer resource_metadata="${MCP_ORIGIN}${metadataPrefix}${url.pathname}"`,
        },
      );
    if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
    const message = (await request.json()) as {
      id?: number;
      method: string;
      params?: { protocolVersion?: string };
    };
    seen.push({ path: url.pathname, token });
    if (message.id === undefined) return new Response(null, { status: 202 });
    if (message.method === "initialize")
      return json(200, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: url.pathname, version: "1" },
        },
      });
    if (message.method === "tools/list")
      return json(200, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          tools: [
            {
              name: `tool${url.pathname.replaceAll("/", "_")}`,
              description: "A fake tool",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      });
    return json(200, { jsonrpc: "2.0", id: message.id, result: {} });
  };
  return { handle, seen };
}

describe.skipIf(!enabled)("MCP server groups (PostgreSQL, local fake servers)", () => {
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let mcpOAuth: McpOAuthBroker;
  const CLIENT_ID = "fake-group-client";
  const issuer = fakeIssuer(CLIENT_ID);
  const mcpFakes = fakeMcpServers(issuer.isValidAccess);
  const network = {
    resolveHostname: async () => [{ address: "203.0.113.10", family: 4 as const }],
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = logicalUrl(request);
      if (url.origin === ISSUER) return issuer.handle(request, url);
      if (url.origin === MCP_ORIGIN) return mcpFakes.handle(request, url);
      throw new Error(`Unexpected request: ${request.method} ${url.href}`);
    },
  };
  const suffix = randomUUID();
  const organizationId = `mcp-groups-org-${suffix}`;
  const secrets = new EncryptedSecretStore("fake-mcp-groups-test-encryption-key");
  let actors: Actor[];
  let groups: McpServerGroupConfig[];
  const exposed: unknown[] = [];

  const config = (servers: string[], issuerUrl = ISSUER) =>
    parseMcpServerGroups(
      JSON.stringify([
        {
          id: "workspace",
          name: "Workspace",
          issuer: issuerUrl,
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          authorizationParams: "access_type=offline&prompt=consent",
          servers: servers.map((name) => ({
            name: name[0]!.toUpperCase() + name.slice(1),
            url: `${MCP_ORIGIN}/${name}/mcp`,
            scopes: `https://scope.example.test/${name} https://scope.example.test/shared`,
          })),
        },
      ]),
    );

  const clientFor = (actor: Actor, mcpServerGroups = groups) =>
    createRouterClient(
      createRouter({
        prisma,
        secrets,
        mcpOAuth,
        events: { notify: () => undefined },
        jobs: { enqueue: async () => undefined },
        remoteConnectors: { resolveHostname: network.resolveHostname },
        env: {
          webOrigin: WEB_ORIGIN,
          defaultProvider: "fake",
          defaultModel: "fake",
          mcpServerGroups,
        },
        dataDir: "/tmp/mcp-groups-db-test",
      } as unknown as RouterDeps),
      { context: { actor } },
    );
  const as = <T>(actor: Actor, fn: () => Promise<T>) => runAsTenant(actor, fn);
  const record = <T>(value: T): T => {
    exposed.push(value);
    return value;
  };
  const groupRows = (actor: Actor) =>
    runAsSystem("read a person's group servers", () =>
      prisma.mcpServer.findMany({
        where: { userId: actor.userId, groupKey: "workspace" },
        orderBy: { createdAt: "asc" },
      }),
    );

  /** One click, one consent: connect, approve at the issuer, finish with the code. */
  async function signIn(actor: Actor) {
    const rpc = clientFor(actor);
    const connected = record(
      await rpc.mcp.groups.connect({
        groupId: "workspace",
        redirectUri: `${WEB_ORIGIN}/mcp/oauth/callback`,
      }),
    );
    if (connected.signIn.status !== "authorization_required") throw new Error("no sign-in");
    const { code, params } = issuer.approve(connected.signIn.authorizationUrl, actor.userId);
    record(
      await rpc.mcp.oauth.complete({
        sessionId: connected.signIn.sessionId,
        state: connected.signIn.sessionId,
        code,
      }),
    );
    return { connected, params };
  }

  /** What the worker does: a connector with its own sessions probes each server. */
  async function probeAll(actor: Actor) {
    const connector = new McpConnector(prisma, secrets, { network }, mcpOAuth);
    try {
      const rows = await groupRows(actor);
      return await Promise.all(
        rows.map((row) => connector.probe(row, { spaceId: actor.spaceId, userId: actor.userId })),
      );
    } finally {
      await connector.close();
    }
  }

  /** Lapses the stored access token, as an hour passing would. */
  async function lapseAccessToken(actor: Actor) {
    await runAsSystem("lapse a group grant", async () => {
      const rows = await groupRows(actor);
      const old = await prisma.secret.findFirstOrThrow({ where: { id: rows[0]!.secretId! } });
      const material = JSON.parse(await secrets.load(old.ciphertext, old.id));
      material.oauth.obtainedAt = Date.now() - 2 * 3600 * 1000;
      const stored = await secrets.put(JSON.stringify(material), {
        operationId: "test",
        traceId: "test",
        spaceId: actor.spaceId,
        userId: actor.userId,
        signal: new AbortController().signal,
      });
      await prisma.secret.create({
        data: {
          id: stored.id,
          userId: actor.userId,
          spaceId: null,
          kind: "mcp",
          ciphertext: stored.ciphertext,
        },
      });
      await prisma.mcpServer.updateMany({
        where: { userId: actor.userId, groupKey: "workspace" },
        data: { secretId: stored.id },
      });
      await prisma.secret.delete({ where: { id: old.id } });
    });
  }

  const storedGrant = (actor: Actor) =>
    runAsSystem("read a group grant", async () => {
      const rows = await groupRows(actor);
      const row = await prisma.secret.findFirstOrThrow({ where: { id: rows[0]!.secretId! } });
      return JSON.parse(await secrets.load(row.ciphertext, row.id));
    });

  beforeAll(async () => {
    groups = config(["drive", "sheets", "docs"]);
    await runAsSystem("mcp groups fixture", async () => {
      db = createDb(process.env.DATABASE_URL!);
      prisma = withSecretPersistence(db.prisma, secrets);
      mcpOAuth = new McpOAuthBroker(prisma, secrets, network);
      await prisma.organization.create({
        data: { id: organizationId, name: "Groups", slug: organizationId, createdAt: new Date() },
      });
      actors = [];
      for (const label of ["a", "b"]) {
        const userId = `mcp-groups-user-${label}-${suffix}`;
        const spaceId = `mcp-groups-space-${label}-${suffix}`;
        await prisma.user.create({
          data: {
            id: userId,
            name: `Person ${label}`,
            email: `${userId}@example.test`,
            emailVerified: false,
          },
        });
        await prisma.space.create({
          data: {
            id: spaceId,
            organizationId,
            name: "General",
            isDefault: label === "a",
            createdByUserId: userId,
          },
        });
        actors.push({ spaceId, userId, email: `${userId}@example.test`, isDeploymentOwner: false });
      }
    });
  });
  beforeEach(() =>
    runAsSystem("mcp groups fixture", async () => {
      for (const actor of actors)
        await prisma.mcpServer.deleteMany({ where: { userId: actor.userId } });
      exposed.length = 0;
      issuer.state.refreshes = 0;
      issuer.state.codeExchanges = 0;
      mcpFakes.seen.length = 0;
      issuer.state.issued.clear();
    }),
  );
  afterAll(async () => {
    await runAsSystem("mcp groups fixture", async () => {
      if (prisma) {
        await prisma.organization.deleteMany({ where: { id: organizationId } });
        await prisma.user.deleteMany({ where: { id: { in: actors.map((a) => a.userId) } } });
        await prisma.$disconnect();
        await db.pool.end();
      }
    });
    await secrets.close();
  });

  it("lists a configured group without its client", async () => {
    const [actor] = actors as [Actor];
    const list = record(await as(actor, () => clientFor(actor).mcp.groups.list()));
    expect(list).toEqual([
      {
        id: "workspace",
        name: "Workspace",
        logo: null,
        servers: [
          { name: "Drive", connected: false },
          { name: "Sheets", connected: false },
          { name: "Docs", connected: false },
        ],
        status: "none",
      },
    ]);
  });

  it("connects every server with one sign-in and one consent", async () => {
    const [actor] = actors as [Actor];
    const { connected, params } = await as(actor, () => signIn(actor));

    // One authorization request, for the union of the scopes, to the configured issuer.
    expect(connected.signIn.status).toBe("authorization_required");
    expect(params.get("client_id")).toBe(CLIENT_ID);
    expect(params.get("redirect_uri")).toBe(`${WEB_ORIGIN}/mcp/oauth/callback`);
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("access_type")).toBe("offline");
    expect(params.get("prompt")).toBe("consent");
    expect(params.get("resource")).toBeNull();
    expect((params.get("scope") ?? "").split(" ").sort()).toEqual([
      "https://scope.example.test/docs",
      "https://scope.example.test/drive",
      "https://scope.example.test/shared",
      "https://scope.example.test/sheets",
    ]);
    expect(issuer.state.codeExchanges).toBe(1);

    // Every server is connected on that grant, which is stored once.
    const servers = record(await as(actor, () => clientFor(actor).mcp.servers.list()));
    expect(servers.map((server) => [server.name, server.oauthStatus, server.groupId])).toEqual([
      ["Docs", "connected", "workspace"],
      ["Drive", "connected", "workspace"],
      ["Sheets", "connected", "workspace"],
    ]);
    const rows = await groupRows(actor);
    expect(new Set(rows.map((row) => row.secretId)).size).toBe(1);
    expect(record(await as(actor, () => clientFor(actor).mcp.groups.list()))[0]?.status).toBe(
      "connected",
    );

    // The one token reaches each server.
    const health = await as(actor, () => probeAll(actor));
    expect(health.map((update) => update.status)).toEqual(["ok", "ok", "ok"]);
    const tokens = new Set(mcpFakes.seen.map((request) => request.token));
    expect([...tokens]).toEqual([`access-${actor.userId}-1`]);
    expect(new Set(mcpFakes.seen.map((request) => request.path))).toEqual(
      new Set(["/drive/mcp", "/sheets/mcp", "/docs/mcp"]),
    );
  });

  it("refreshes the shared grant once and every server gets the new token", async () => {
    const [actor] = actors as [Actor];
    await as(actor, () => signIn(actor));
    await lapseAccessToken(actor);
    mcpFakes.seen.length = 0;

    const health = await as(actor, () => probeAll(actor));

    expect(health.map((update) => update.status)).toEqual(["ok", "ok", "ok"]);
    // A rotating refresh token works once: a second refresh would have been refused.
    expect(issuer.state.refreshes).toBe(1);
    const refreshed = `access-${actor.userId}-2`;
    expect(new Set(mcpFakes.seen.map((request) => request.token))).toEqual(new Set([refreshed]));
    expect(new Set(mcpFakes.seen.map((request) => request.path)).size).toBe(3);
    const rows = await groupRows(actor);
    expect(new Set(rows.map((row) => row.secretId)).size).toBe(1);
    expect((await storedGrant(actor)).oauth.tokens).toMatchObject({
      access_token: refreshed,
      refresh_token: `refresh-${actor.userId}-2`,
    });
  });

  it("disconnects every server at once and keeps the client for the next sign-in", async () => {
    const [actor] = actors as [Actor];
    await as(actor, () => signIn(actor));

    record(await as(actor, () => clientFor(actor).mcp.groups.disconnect({ groupId: "workspace" })));

    const servers = await as(actor, () => clientFor(actor).mcp.servers.list());
    expect(servers.map((server) => server.oauthStatus)).toEqual(["none", "none", "none"]);
    expect((await storedGrant(actor)).oauth).toBeUndefined();
    expect((await storedGrant(actor)).oauthClient.client_id).toBe(CLIENT_ID);
    expect((await as(actor, () => clientFor(actor).mcp.groups.list()))[0]?.status).toBe("none");

    // Signing in again works without any setup.
    await as(actor, () => signIn(actor));
    expect((await as(actor, () => clientFor(actor).mcp.groups.list()))[0]?.status).toBe(
      "connected",
    );
  });

  it("disconnecting one server of the group disconnects them all", async () => {
    const [actor] = actors as [Actor];
    await as(actor, () => signIn(actor));
    const [first] = await groupRows(actor);

    await as(actor, () => clientFor(actor).mcp.oauth.disconnect({ serverId: first!.id }));

    const servers = await as(actor, () => clientFor(actor).mcp.servers.list());
    expect(servers.map((server) => server.oauthStatus)).toEqual(["none", "none", "none"]);
  });

  it("refuses a server that publishes a different issuer and sends the client nowhere", async () => {
    const [actor] = actors as [Actor];
    const rogue = config(["drive", "rogue"]);
    const before = issuer.state.requests.length;

    await expect(
      as(actor, () =>
        clientFor(actor, rogue).mcp.groups.connect({
          groupId: "workspace",
          redirectUri: `${WEB_ORIGIN}/mcp/oauth/callback`,
        }),
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining("Rogue signs in at a different authorization server"),
    });

    expect(issuer.state.codeExchanges).toBe(0);
    expect(issuer.state.requests.length).toBe(before);
    expect(
      await runAsSystem("count a person's grants", () =>
        prisma.mcpOAuthSession.count({ where: { userId: actor.userId } }),
      ),
    ).toBe(0);
  });

  it("gives each person their own grant", async () => {
    const [first, second] = actors as [Actor, Actor];
    await as(first, () => signIn(first));
    await as(second, () => signIn(second));

    const [a, b] = await Promise.all([groupRows(first), groupRows(second)]);
    expect(new Set([...a, ...b].map((row) => row.secretId)).size).toBe(2);

    mcpFakes.seen.length = 0;
    await as(first, () => probeAll(first));
    expect(new Set(mcpFakes.seen.map((request) => request.token))).toEqual(
      new Set([`access-${first.userId}-1`]),
    );
    mcpFakes.seen.length = 0;
    await as(second, () => probeAll(second));
    expect(new Set(mcpFakes.seen.map((request) => request.token))).toEqual(
      new Set([`access-${second.userId}-1`]),
    );

    // One person disconnecting leaves the other connected.
    await as(first, () => clientFor(first).mcp.groups.disconnect({ groupId: "workspace" }));
    expect((await as(second, () => clientFor(second).mcp.groups.list()))[0]?.status).toBe(
      "connected",
    );
    expect((await as(first, () => clientFor(first).mcp.groups.list()))[0]?.status).toBe("none");
    // The other person's servers are not reachable through this person's account.
    await expect(
      as(first, () => clientFor(first).mcp.oauth.begin({ serverId: b[0]!.id })),
    ).rejects.toBeDefined();
  });

  it("never returns the client secret or a token", async () => {
    const [actor] = actors as [Actor];
    await as(actor, () => signIn(actor));
    record(await as(actor, () => clientFor(actor).mcp.groups.list()));
    record(await as(actor, () => clientFor(actor).mcp.servers.list()));
    const grant = await storedGrant(actor);

    const text = JSON.stringify(exposed);
    expect(text).not.toContain(CLIENT_SECRET);
    expect(text).not.toContain(grant.oauth.tokens.access_token);
    expect(text).not.toContain(grant.oauth.tokens.refresh_token);
    // The secret is held only in the encrypted credential.
    expect(grant.oauthClient.client_secret).toBe(CLIENT_SECRET);
    const rows = await runAsSystem("read raw rows", () =>
      prisma.mcpServer.findMany({ where: { userId: actor.userId } }),
    );
    expect(JSON.stringify(rows)).not.toContain(CLIENT_SECRET);
  });

  it("keeps the grant when one server is removed and drops it with the last", async () => {
    const [actor] = actors as [Actor];
    await as(actor, () => signIn(actor));
    const rows = await groupRows(actor);

    await as(actor, () => clientFor(actor).mcp.servers.remove({ id: rows[0]!.id }));
    const rest = await groupRows(actor);
    expect(rest).toHaveLength(2);
    expect(
      (await as(actor, () => clientFor(actor).mcp.servers.list())).map((s) => s.oauthStatus),
    ).toEqual(["connected", "connected"]);

    for (const row of rest)
      await as(actor, () => clientFor(actor).mcp.servers.remove({ id: row.id }));
    expect(
      await runAsSystem("count credentials", () =>
        prisma.secret.count({ where: { id: rows[0]!.secretId! } }),
      ),
    ).toBe(0);
  });

  it("does not let a group server be edited apart from its group", async () => {
    const [actor] = actors as [Actor];
    await as(actor, () => signIn(actor));
    const [row] = await groupRows(actor);

    await expect(
      as(actor, () => clientFor(actor).mcp.servers.update({ id: row!.id, secret: "token" })),
    ).rejects.toMatchObject({ message: expect.stringContaining("managed with its group") });
  });

  it("refuses to connect a group for an app the person already added by hand", async () => {
    const [actor] = actors as [Actor];
    await as(actor, () =>
      clientFor(actor).mcp.servers.create({
        slug: "my-drive",
        name: "My Drive",
        transport: "streamable_http",
        endpoint: `${MCP_ORIGIN}/drive/mcp`,
        headers: {},
      } as never),
    );

    await expect(
      as(actor, () => clientFor(actor).mcp.groups.connect({ groupId: "workspace" })),
    ).rejects.toMatchObject({ message: expect.stringContaining("already added") });
  });

  it("starts over when the operator changes the client, and joins apps added later", async () => {
    const [actor] = actors as [Actor];
    await as(actor, () => signIn(actor));
    const wider = config(["drive", "sheets", "docs", "extra"]);

    // An app the operator added since is offered to add; the apps already connected stay so.
    const listed = await as(actor, () => clientFor(actor, wider).mcp.groups.list());
    expect(listed[0]?.status).toBe("connected");
    expect(listed[0]?.servers.find((server) => server.name === "Extra")?.connected).toBe(false);

    await as(actor, () =>
      clientFor(actor, wider).mcp.groups.connect({
        groupId: "workspace",
        redirectUri: `${WEB_ORIGIN}/mcp/oauth/callback`,
      }),
    );

    const rows = await groupRows(actor);
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((row) => row.secretId)).size).toBe(1);
    // The scope grew, but the grant stays until the new sign-in finishes.
    const grant = await storedGrant(actor);
    expect(grant.oauth?.tokens).toBeDefined();
    expect(grant.pendingScope).toBe(true);
  });

  it("connects only the apps picked, asks for their scopes, and adds more later", async () => {
    const [actor] = actors as [Actor];
    const rpc = clientFor(actor);
    const first = await as(actor, () =>
      rpc.mcp.groups.connect({
        groupId: "workspace",
        servers: ["Sheets"],
        redirectUri: `${WEB_ORIGIN}/mcp/oauth/callback`,
      }),
    );
    const signIn = first.signIn;
    if (signIn.status !== "authorization_required") throw new Error("no sign-in");
    const { code, params } = issuer.approve(signIn.authorizationUrl, actor.userId);
    expect((params.get("scope") ?? "").split(" ").sort()).toEqual([
      "https://scope.example.test/shared",
      "https://scope.example.test/sheets",
    ]);
    await as(actor, () =>
      rpc.mcp.oauth.complete({
        sessionId: signIn.sessionId,
        state: signIn.sessionId,
        code,
      }),
    );
    expect((await groupRows(actor)).map((row) => row.name)).toEqual(["Sheets"]);

    // The skipped apps do not ask for a reconnect.
    const [listed] = await as(actor, () => rpc.mcp.groups.list());
    expect(listed?.status).toBe("connected");
    expect(listed?.servers).toEqual([
      { name: "Drive", connected: false },
      { name: "Sheets", connected: true },
      { name: "Docs", connected: false },
    ]);

    // Adding an app signs in again for the apps the person has, old and new.
    const second = await as(actor, () =>
      rpc.mcp.groups.connect({
        groupId: "workspace",
        servers: ["Docs"],
        redirectUri: `${WEB_ORIGIN}/mcp/oauth/callback`,
      }),
    );
    if (second.signIn.status !== "authorization_required") throw new Error("no sign-in");
    const again = issuer.approve(second.signIn.authorizationUrl, actor.userId);
    expect((again.params.get("scope") ?? "").split(" ").sort()).toEqual([
      "https://scope.example.test/docs",
      "https://scope.example.test/shared",
      "https://scope.example.test/sheets",
    ]);
    const rows = await groupRows(actor);
    expect(rows.map((row) => row.name)).toEqual(["Sheets", "Docs"]);
    expect(new Set(rows.map((row) => row.secretId)).size).toBe(1);

    await expect(
      as(actor, () => rpc.mcp.groups.connect({ groupId: "workspace", servers: ["Nope"] })),
    ).rejects.toMatchObject({ message: expect.stringContaining("no app named Nope") });
  });

  it("signs a server added on its own at a group's address in with the group's client", async () => {
    const [actor] = actors as [Actor];
    const rpc = clientFor(actor);
    const server = await as(actor, () =>
      rpc.mcp.servers.create({
        slug: "my-sheets",
        name: "My Sheets",
        transport: "streamable_http",
        endpoint: `${MCP_ORIGIN}/sheets/mcp`,
        headers: {},
      } as never),
    );
    // It shows as waiting for sign-in, never as needing a client of its own.
    expect(server.health.code ?? null).toBeNull();

    const started = record(
      await as(actor, () =>
        rpc.mcp.oauth.begin({
          serverId: server.id,
          redirectUri: `${WEB_ORIGIN}/mcp/oauth/callback`,
        }),
      ),
    );
    if (started.status !== "authorization_required") throw new Error("no sign-in");
    const { code, params } = issuer.approve(started.authorizationUrl, actor.userId);
    expect(params.get("client_id")).toBe(CLIENT_ID);
    expect(params.get("access_type")).toBe("offline");
    // Only this server's scopes, not the whole group's.
    expect((params.get("scope") ?? "").split(" ").sort()).toEqual([
      "https://scope.example.test/shared",
      "https://scope.example.test/sheets",
    ]);
    record(
      await as(actor, () =>
        rpc.mcp.oauth.complete({ sessionId: started.sessionId, state: started.sessionId, code }),
      ),
    );

    const listed = record(await as(actor, () => rpc.mcp.servers.list()));
    expect(listed.map((row) => [row.name, row.oauthStatus, row.groupId ?? null])).toEqual([
      ["My Sheets", "connected", null],
    ]);
    // A sign-in of its own: the group stays unconnected and nothing joins it.
    expect(await groupRows(actor)).toEqual([]);
    expect((await as(actor, () => rpc.mcp.groups.list()))[0]?.status).toBe("none");
    expect(JSON.stringify(exposed)).not.toContain(CLIENT_SECRET);
  });

  it("keeps a client the person entered for a server at a group's address", async () => {
    const [actor] = actors as [Actor];
    const rpc = clientFor(actor);
    const server = await as(actor, () =>
      rpc.mcp.servers.create({
        slug: "own-docs",
        name: "Own Docs",
        transport: "streamable_http",
        endpoint: `${MCP_ORIGIN}/docs/mcp`,
        headers: {},
        oauthClient: { clientId: "their-own-client" },
      } as never),
    );
    await as(actor, () =>
      rpc.mcp.oauth
        .begin({ serverId: server.id, redirectUri: `${WEB_ORIGIN}/mcp/oauth/callback` })
        .catch(() => undefined),
    );
    const [row] = await as(actor, () => rpc.mcp.servers.list());
    expect(row?.oauthClientId).toBe("their-own-client");
  });
});
