import { createHash } from "node:crypto";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import {
  MCP_OAUTH_CLIENT_REQUIRED,
  MCP_OAUTH_RESOURCE_REFUSED,
  MOBILE_MCP_OAUTH_STATE_PREFIX,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import { getLogger } from "@rakazo/logging";
import { afterEach, describe, expect, it, vi } from "vitest";
import { needsMcpOAuthClient, recordMcpServerHealth } from "../mcp-server-health.js";
import { MAX_AUTHORIZATION_URL_LENGTH, McpSession } from "../mcp-transport.js";
import { expectedFailure } from "../sessions/mcp-connection-errors.js";
import type { OAuthMaterial } from "./mcp-oauth.js";
import { MCP_LOOPBACK_REDIRECT_URI, McpOAuthBroker, StoredMcpOAuthProvider } from "./mcp-oauth.js";
import type { McpOAuthDefaultClients } from "./mcp-oauth-default-clients.js";
import {
  fixedMcpOAuthDefaultClients,
  parseMcpOAuthDefaultClients,
} from "./mcp-oauth-default-clients.js";
import {
  McpOAuthClientRequiredError,
  McpOAuthRefusedError,
  McpOAuthStoreError,
  McpOAuthUnavailableError,
  McpOAuthUnsupportedAuthError,
  McpReauthorizationRequiredError,
} from "./mcp-oauth-errors.js";
import { oauthMaterialSecrets } from "./mcp-oauth-secrets.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const TEST_NETWORK = {
  // Read the global per call so a fetch stubbed after construction still wins.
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

function deploymentOwner(ownerUserId: string) {
  return { findUnique: vi.fn(async () => ({ ownerUserId })) };
}

function oauthSessionStore() {
  return {
    count: vi.fn().mockResolvedValue(0),
    findFirst: vi.fn(),
    create: vi.fn().mockResolvedValue({}),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  };
}

/** Counts the bytes read from clones of `status` responses, which the MCP fetch re-wraps. */
function trackClonedBodies(status: number): () => number {
  let bytes = 0;
  const clone = Response.prototype.clone;
  vi.spyOn(Response.prototype, "clone").mockImplementation(function (this: Response) {
    const cloned = clone.call(this);
    const reader = this.status === status ? cloned.body?.getReader() : undefined;
    if (!reader) return cloned;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        bytes += next.value.byteLength;
        controller.enqueue(next.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return new Response(body, {
      status: cloned.status,
      statusText: cloned.statusText,
      headers: cloned.headers,
    });
  });
  return () => bytes;
}

function chunkedBody(totalBytes: number, chunkBytes: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(chunkBytes, totalBytes - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(0x61));
    },
  });
}

async function rejectedOAuthBegin(
  register: ((request: Request) => Response | Promise<Response>) | null,
  secret?: string,
  put: () => Promise<unknown> = async () => ({ id: "secret-1", ciphertext: "encrypted" }),
  mobileCallback?: string,
  authMethods?: string[],
): Promise<Error> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = logicalHref(input, init);
      if (url === "https://mcp.example.test/mcp" && request.method === "POST") {
        return new Response("missing bearer token", {
          status: 401,
          headers: {
            "content-type": "text/plain",
            "WWW-Authenticate":
              'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
          },
        });
      }
      if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: "https://mcp.example.test/mcp",
          authorization_servers: ["https://auth.example.test"],
        });
      }
      if (url === "https://auth.example.test/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "https://auth.example.test",
          authorization_endpoint: "https://auth.example.test/authorize",
          token_endpoint: "https://auth.example.test/token",
          ...(register ? { registration_endpoint: "https://auth.example.test/register" } : {}),
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code"],
          code_challenge_methods_supported: ["S256"],
          ...(authMethods ? { token_endpoint_auth_methods_supported: authMethods } : {}),
        });
      }
      if (register && url === "https://auth.example.test/register" && request.method === "POST") {
        return register(request);
      }
      throw new Error(`Unexpected request: ${request.method} ${url}`);
    }),
  );
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue([]),
    mcpServer: {
      findFirst: vi.fn().mockResolvedValue({
        endpoint: "https://mcp.example.test/mcp",
        secretId: secret ? "secret-1" : null,
      }),
      update: vi.fn().mockResolvedValue({}),
    },
    secret: {
      findFirst: vi
        .fn()
        .mockResolvedValue(secret ? { id: "secret-1", ciphertext: "encrypted" } : undefined),
      create: vi.fn().mockResolvedValue({}),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = {
    mcpServer: {
      findFirst: vi.fn().mockResolvedValue({
        id: "server-1",
        endpoint: "https://mcp.example.test/mcp",
        secretId: secret ? "secret-1" : null,
      }),
    },
    secret: {
      findFirst: vi
        .fn()
        .mockResolvedValue(secret ? { id: "secret-1", ciphertext: "encrypted" } : undefined),
      create: vi.fn(),
      deleteMany: vi.fn(),
    },
    mcpOAuthSession: oauthSessionStore(),
    $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
  };
  const broker = new McpOAuthBroker(
    prisma as never,
    {
      load: vi.fn(() => JSON.stringify(secret ? { secret } : {})),
      put: vi.fn(put),
    } as never,
    TEST_NETWORK,
  );
  const error = await broker
    .begin({
      serverId: "server-1",
      spaceId: "workspace-1",
      userId: "user-1",
      client: mobileCallback ? "mobile" : undefined,
      redirectUri: mobileCallback ?? "http://127.0.0.1:5173/mcp/oauth/callback",
    })
    .then(
      () => null,
      (caught: unknown) => caught,
    );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

describe("MCP OAuth", () => {
  function expiringMaterial(obtainedAt: number) {
    return {
      oauth: {
        tokens: {
          access_token: "old-access",
          refresh_token: "old-refresh",
          token_type: "Bearer",
          expires_in: 7200,
        },
        obtainedAt,
        clientInformation: { client_id: "client-1" },
        discoveryState: {
          authorizationServerUrl: "https://auth.example.test",
          authorizationServerMetadata: {
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            response_types_supported: ["code"],
          },
          resourceMetadata: {
            resource: "https://mcp.example.test",
            authorization_servers: ["https://auth.example.test"],
          },
        },
      },
    };
  }

  /**
   * One MCP server row and its secret records, shared by every broker the way the
   * API and worker share a database. The credential advisory lock is a real mutex
   * held until the transaction that took it ends.
   */
  function sharedCredentials(
    material: OAuthMaterial | null,
    endpoint: string | null = "https://mcp.example.test/mcp",
  ) {
    const values = new Map<string, string>();
    let nextRecord = 0;
    const secrets = {
      put: vi.fn(async (plaintext: string) => {
        nextRecord += 1;
        values.set(`cipher-${nextRecord}`, plaintext);
        return { id: `secret-${nextRecord}`, ciphertext: `cipher-${nextRecord}` };
      }),
      load: vi.fn(async (ciphertext: string) => {
        const value = values.get(ciphertext);
        if (value === undefined) throw new Error("secret not found");
        return value;
      }),
      delete: vi.fn(async (ciphertext: string) => {
        values.delete(ciphertext);
      }),
    };
    const rows: Array<{ id: string; ciphertext: string }> = [];
    const sessions: Array<{
      id: string;
      serverId: string;
      spaceId: string;
      userId: string;
      endpoint: string;
      redirectUri: string;
      oauthCiphertext: string;
      createdAt: Date;
    }> = [];
    const server = {
      id: "server-1",
      endpoint,
      secretId: null as string | null,
      revision: 1,
    };
    let lock = Promise.resolve();
    let credentialLocked = false;
    const lockSettings: string[] = [];
    const transactionOptions: unknown[] = [];
    const tables = {
      mcpOAuthSession: {
        count: async () => sessions.length,
        findFirst: async ({ where }: { where: { id: string } }) =>
          sessions.find((session) => session.id === where.id) ?? null,
        create: async ({ data }: { data: Omit<(typeof sessions)[number], "createdAt"> }) => {
          sessions.push({ ...data, createdAt: new Date() });
          return data;
        },
        deleteMany: async ({
          where,
        }: {
          where: { id?: string; serverId?: string; createdAt?: { lt: Date } };
        }) => {
          const doomed = sessions.filter((session) =>
            where.id
              ? session.id === where.id
              : where.serverId
                ? session.serverId === where.serverId
                : where.createdAt
                  ? session.createdAt < where.createdAt.lt
                  : true,
          );
          for (const session of doomed) sessions.splice(sessions.indexOf(session), 1);
          return { count: doomed.length };
        },
      },
      mcpServer: {
        findFirst: async () => ({ ...server }),
        update: async ({
          data,
        }: {
          data: { secretId?: string | null; revision?: { increment: number } };
        }) => {
          if (data.secretId !== undefined) server.secretId = data.secretId;
          if (data.revision) server.revision += data.revision.increment;
          return { ...server };
        },
      },
      secret: {
        findFirst: async ({ where }: { where: { id: string } }) => {
          const row = rows.find((candidate) => candidate.id === where.id);
          return row ? { ...row } : null;
        },
        findUnique: async ({ where }: { where: { id: string } }) =>
          rows.find((candidate) => candidate.id === where.id) ?? null,
        create: async ({ data }: { data: { id: string; ciphertext: string } }) => {
          rows.push({ id: data.id, ciphertext: data.ciphertext });
          return data;
        },
        deleteMany: async ({ where }: { where: { id: string } }) => {
          const index = rows.findIndex((row) => row.id === where.id);
          if (index >= 0) rows.splice(index, 1);
          return { count: index >= 0 ? 1 : 0 };
        },
        count: async ({ where }: { where: { ciphertext: string } }) =>
          rows.filter((row) => row.ciphertext === where.ciphertext).length,
      },
      botSecret: { count: async () => 0 },
      integrationProviderConfig: { count: async () => 0 },
    };
    const prisma = {
      ...tables,
      $transaction: async <T>(callback: (tx: unknown) => Promise<T>, options?: unknown) => {
        transactionOptions.push(options);
        let release: Deferred | undefined;
        const created: string[] = [];
        const tx = {
          ...tables,
          secret: {
            ...tables.secret,
            create: (args: { data: { id: string; ciphertext: string } }) => {
              created.push(args.data.id);
              return tables.secret.create(args);
            },
          },
          $queryRaw: async () => [],
          $executeRaw: async (sql: TemplateStringsArray) => {
            lockSettings.push(sql.join("?"));
            if (!sql.join("").includes("pg_advisory_xact_lock") || release) return 1;
            const held = lock;
            release = deferred();
            lock = release.promise;
            await held;
            credentialLocked = true;
            return 1;
          },
        };
        try {
          return await callback(tx);
        } catch (error) {
          // A rolled-back transaction keeps none of the secret rows it created.
          for (const id of created) await tables.secret.deleteMany({ where: { id } });
          throw error;
        } finally {
          if (release) credentialLocked = false;
          release?.resolve();
        }
      },
    };
    const ready =
      material === null
        ? Promise.resolve()
        : (async () => {
            const record = await secrets.put(JSON.stringify(material));
            rows.push(record);
            server.secretId = record.id;
          })();
    const stored = async (): Promise<OAuthMaterial> => {
      const row = rows.find((candidate) => candidate.id === server.secretId);
      return row ? JSON.parse(await secrets.load(row.ciphertext)) : {};
    };
    const context = { spaceId: "workspace-1", userId: "user-1" };
    /** A process of its own: a broker with nothing in memory but the database. */
    const startProcess = async (
      network: typeof fetch,
      allowPrivateEndpoint = false,
      defaultClients?: McpOAuthDefaultClients,
    ) => {
      await ready;
      const broker = new McpOAuthBroker(
        prisma as never,
        secrets as never,
        { fetch: network, resolveHostname: TEST_NETWORK.resolveHostname },
        allowPrivateEndpoint,
        undefined,
        fixedMcpOAuthDefaultClients(defaultClients),
      );
      const provider = await broker.providerFor(server, context);
      if (!(provider instanceof StoredMcpOAuthProvider)) throw new Error("expected a provider");
      return { broker, provider };
    };
    /** Another writer (the settings API) replacing the stored credential. */
    const replaceStored = async (next: OAuthMaterial) => {
      const record = await secrets.put(JSON.stringify(next));
      rows.push(record);
      server.secretId = record.id;
    };
    /** A sign-in `begin` would leave behind for the given flow state. */
    const beginSession = async (flow: OAuthMaterial) => {
      const snapshot = await secrets.put(JSON.stringify(flow));
      const session = {
        id: `session-${sessions.length + 1}`,
        serverId: server.id,
        spaceId: context.spaceId,
        userId: context.userId,
        endpoint: endpoint ?? "https://auth.example.test",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        oauthCiphertext: snapshot.ciphertext,
        createdAt: new Date(),
      };
      sessions.push(session);
      return session;
    };
    return {
      startProcess,
      stored,
      replaceStored,
      beginSession,
      secrets,
      prisma,
      server,
      context,
      lockSettings,
      transactionOptions,
      get credentialLocked() {
        return credentialLocked;
      },
      tables,
    };
  }

  /** A public-client authorization server: each refresh token works once. */
  function rotatingAuthServer(first = "old-refresh") {
    let generation = 0;
    let live: string | undefined = first;
    const requests: URLSearchParams[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = logicalHref(input, init);
      if (url !== "https://auth.example.test/token") throw new Error(`Unexpected ${url}`);
      const body = new URLSearchParams(await new Request(input, init).text());
      requests.push(body);
      if (body.get("refresh_token") !== live) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      generation += 1;
      live = `refresh-${generation}`;
      return Response.json({
        access_token: `access-${generation}`,
        refresh_token: live,
        token_type: "Bearer",
        expires_in: 7200,
      });
    });
    return {
      fetch,
      requests,
      revoke: () => {
        live = undefined;
      },
    };
  }

  const EXPIRED = () => Date.now() - 3 * 60 * 60 * 1000;

  /** A public authorization server that registers clients and issues tokens for any code. */
  function issuingAuthServer() {
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = logicalHref(input, init);
      if (url === "https://auth.example.test/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "https://auth.example.test",
          authorization_endpoint: "https://auth.example.test/authorize",
          token_endpoint: "https://auth.example.test/token",
          registration_endpoint: "https://auth.example.test/register",
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
        });
      }
      if (url === "https://auth.example.test/register") {
        return Response.json({ client_id: "dynamic-1" });
      }
      if (url === "https://auth.example.test/token") {
        return Response.json({
          access_token: "issued-access",
          refresh_token: "issued-refresh",
          token_type: "Bearer",
          expires_in: 7200,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    return { fetch };
  }

  it("renews an expired token once and stores the rotated grant", async () => {
    const server = rotatingAuthServer();
    const shared = sharedCredentials(expiringMaterial(EXPIRED()));
    const { provider, broker } = await shared.startProcess(server.fetch);

    const [first, second] = await Promise.all([provider.tokens(), provider.tokens()]);

    expect(first).toMatchObject({ access_token: "access-1", refresh_token: "refresh-1" });
    expect(second).toMatchObject({ access_token: "access-1" });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]?.get("grant_type")).toBe("refresh_token");
    expect(server.requests[0]?.get("refresh_token")).toBe("old-refresh");
    expect(server.requests[0]?.get("client_id")).toBe("client-1");
    expect(server.requests[0]?.get("resource")).toBe("https://mcp.example.test");
    expect((await shared.stored()).oauth?.tokens).toMatchObject({ refresh_token: "refresh-1" });
    expect(await broker.statusFor(shared.server, shared.context)).toBe("connected");
    // Waiting for another process's refresh must not eat the budget for this one's write.
    expect(shared.lockSettings[0]).toContain("lock_timeout");
  });

  it("keeps a private-network HTTP resource through the broker and refresh when the instance opts in", async () => {
    const resource = "http://192.0.2.10:8123/mcp";
    const material = expiringMaterial(EXPIRED());
    material.oauth.discoveryState.resourceMetadata.resource = resource;
    const server = rotatingAuthServer();
    const shared = sharedCredentials(material, resource);
    const { provider } = await shared.startProcess(server.fetch, true);

    expect(await provider.validateResourceURL(resource, resource)).toEqual(new URL(resource));
    await provider.tokens();
    expect(server.requests[0]?.get("resource")).toBe(resource);
  });

  it.each([
    ["one after the other", false],
    ["at the same time", true],
  ])(
    "lets a second process adopt the rotated grant when both refresh %s",
    async (_name, concurrent) => {
      const server = rotatingAuthServer();
      const shared = sharedCredentials(expiringMaterial(EXPIRED()));
      const api = await shared.startProcess(server.fetch);
      const worker = await shared.startProcess(server.fetch);

      const [fromApi, fromWorker] = concurrent
        ? await Promise.all([api.provider.tokens(), worker.provider.tokens()])
        : [await api.provider.tokens(), await worker.provider.tokens()];

      expect(fromApi).toMatchObject({ access_token: "access-1", refresh_token: "refresh-1" });
      expect(fromWorker).toEqual(fromApi);
      expect(server.requests.map((request) => request.get("refresh_token"))).toEqual([
        "old-refresh",
      ]);
      expect((await shared.stored()).oauth?.tokens).toMatchObject({ refresh_token: "refresh-1" });
      expect(await worker.broker.statusFor(shared.server, shared.context)).toBe("connected");
    },
  );

  /**
   * An MCP server that has already revoked `old-access` before its stored expiry.
   * `onRejected` runs before each 401 so a test can line the rejections up.
   */
  function earlyRevokingMcpServer(
    authFetch: typeof globalThis.fetch,
    onRejected: () => Promise<void> = async () => undefined,
  ) {
    const bearers: string[] = [];
    const network = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (logicalHref(input, init) !== "https://mcp.example.test/mcp")
        return authFetch(input, init);
      const request = new Request(input, init);
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const bearer = request.headers.get("authorization") ?? "";
      bearers.push(bearer);
      if (bearer === "Bearer old-access") {
        await onRejected();
        return new Response(null, { status: 401 });
      }
      const body = (await request.json()) as { id?: number; method: string };
      if (body.method !== "initialize") return new Response(null, { status: 202 });
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          serverInfo: { name: "fake", version: "1" },
        },
      });
    });
    const connect = (provider: StoredMcpOAuthProvider, session: McpSession) =>
      session.connectRemote({
        url: "https://mcp.example.test/mcp",
        authProvider: provider,
        network: { fetch: network, resolveHostname: TEST_NETWORK.resolveHostname },
      });
    return { network, bearers, connect };
  }

  const reauthorizableMaterial = () => ({
    oauth: {
      ...expiringMaterial(Date.now()).oauth,
      redirectUri: "https://app.example.test/mcp/oauth/callback",
    },
  });

  it("routes the SDK's refresh after a 401 before expiry through one locked refresh", async () => {
    const auth = rotatingAuthServer();
    const shared = sharedCredentials(reauthorizableMaterial());
    // Hold both 401s until each process has one.
    let rejected = 0;
    const bothRejected = deferred();
    const mcp = earlyRevokingMcpServer(auth.fetch, async () => {
      rejected += 1;
      if (rejected === 2) bothRejected.resolve();
      await bothRejected.promise;
    });
    const api = await shared.startProcess(mcp.network);
    const worker = await shared.startProcess(mcp.network);
    const sessions = [new McpSession(), new McpSession()];

    try {
      await Promise.all([
        mcp.connect(api.provider, sessions[0] as McpSession),
        mcp.connect(worker.provider, sessions[1] as McpSession),
      ]);
    } finally {
      await Promise.all(sessions.map((session) => session.close()));
    }

    expect(auth.requests.map((request) => request.get("refresh_token"))).toEqual(["old-refresh"]);
    expect(await api.provider.tokens()).toMatchObject({ access_token: "access-1" });
    expect(await worker.provider.tokens()).toMatchObject({ access_token: "access-1" });
    expect(mcp.bearers.filter((bearer) => bearer !== "Bearer old-access")).toEqual(
      Array(mcp.bearers.length - 2).fill("Bearer access-1"),
    );
    expect((await shared.stored()).oauth?.tokens).toMatchObject({ refresh_token: "refresh-1" });
  });

  it("keeps the grant when the refresh after a 401 fails temporarily", async () => {
    const shared = sharedCredentials(reauthorizableMaterial());
    const mcp = earlyRevokingMcpServer(async () => {
      throw new TypeError("network unavailable");
    });
    const { provider } = await shared.startProcess(mcp.network);
    const before = await shared.stored();
    const session = new McpSession();

    try {
      const error = await mcp.connect(provider, session).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(McpReauthorizationRequiredError);
    } finally {
      await session.close();
    }

    expect(await provider.tokens()).toMatchObject({ access_token: "old-access" });
    expect(await shared.stored()).toEqual(before);
  });

  it("refreshes with the stored token when the adopted grant has expired as well", async () => {
    const server = rotatingAuthServer();
    const shared = sharedCredentials(expiringMaterial(EXPIRED()));
    const api = await shared.startProcess(server.fetch);
    const worker = await shared.startProcess(server.fetch);
    await api.provider.tokens();
    vi.useFakeTimers({ now: Date.now() + 3 * 60 * 60 * 1000, toFake: ["Date"] });
    try {
      expect(await worker.provider.tokens()).toMatchObject({ refresh_token: "refresh-2" });
    } finally {
      vi.useRealTimers();
    }
    expect(server.requests.map((request) => request.get("refresh_token"))).toEqual([
      "old-refresh",
      "refresh-1",
    ]);
  });

  it("never overwrites a rotated grant with a stale process's clear or metadata write", async () => {
    const server = rotatingAuthServer();
    const shared = sharedCredentials(expiringMaterial(EXPIRED()));
    const api = await shared.startProcess(server.fetch);
    const worker = await shared.startProcess(server.fetch);
    await api.provider.tokens();

    // The SDK clears tokens after a rejected refresh of the stale copy.
    await worker.provider.invalidateCredentials("tokens");
    expect((await shared.stored()).oauth?.tokens).toMatchObject({ refresh_token: "refresh-1" });
    expect(await worker.provider.tokens()).toMatchObject({ refresh_token: "refresh-1" });

    await worker.provider.saveDiscoveryState({
      authorizationServerUrl: "https://auth.example.test",
    });
    expect((await shared.stored()).oauth).toMatchObject({
      tokens: { refresh_token: "refresh-1" },
      discoveryState: { authorizationServerUrl: "https://auth.example.test" },
    });
    expect(await worker.broker.statusFor(shared.server, shared.context)).toBe("connected");
  });

  it("lets newly issued tokens replace the stored grant", async () => {
    const server = rotatingAuthServer();
    const shared = sharedCredentials(expiringMaterial(EXPIRED()));
    const api = await shared.startProcess(server.fetch);
    const worker = await shared.startProcess(server.fetch);
    await api.provider.tokens();

    await worker.provider.saveTokens({
      access_token: "reauthorized",
      refresh_token: "reauthorized-refresh",
      token_type: "Bearer",
    });

    expect((await shared.stored()).oauth?.tokens).toMatchObject({
      refresh_token: "reauthorized-refresh",
    });

    // A reused access token still carries a newly issued refresh token.
    await worker.provider.saveTokens({
      access_token: "reauthorized",
      refresh_token: "reissued-refresh",
      token_type: "Bearer",
    });
    expect((await shared.stored()).oauth?.tokens).toMatchObject({
      refresh_token: "reissued-refresh",
    });
  });

  it("clears only the tokens when the stored grant is revoked", async () => {
    const server = rotatingAuthServer();
    server.revoke();
    const shared = sharedCredentials(expiringMaterial(EXPIRED()));
    const { provider, broker } = await shared.startProcess(server.fetch);

    const [first, second] = await Promise.all([provider.tokens(), provider.tokens()]);

    expect(first).toBeUndefined();
    expect(second).toBeUndefined();
    expect(await provider.tokens()).toBeUndefined();
    expect(server.requests).toHaveLength(1);
    const stored = await shared.stored();
    expect(stored.oauth?.tokens).toBeUndefined();
    expect(stored.oauth?.obtainedAt).toBeUndefined();
    expect(stored.oauth?.clientInformation).toEqual({ client_id: "client-1" });
    expect(provider.clientInformation()).toEqual({ client_id: "client-1" });
    expect(await broker.statusFor(shared.server, shared.context)).toBe("reconnect");
  });

  it.each([
    [
      "the network fails",
      async () => {
        throw new TypeError("network unavailable");
      },
    ],
    ["the server errors", async () => Response.json({ error: "server_error" }, { status: 500 })],
  ])("keeps the current token when %s", async (_name, fetch) => {
    const shared = sharedCredentials(expiringMaterial(EXPIRED()));
    const { provider } = await shared.startProcess(vi.fn(fetch));
    const before = await shared.stored();

    expect(await provider.tokens()).toMatchObject({ access_token: "old-access" });
    expect(await shared.stored()).toEqual(before);
  });

  it("stores a rotated grant when the first commit after the refresh fails", async () => {
    const server = rotatingAuthServer();
    const shared = sharedCredentials(expiringMaterial(EXPIRED()));
    const { provider } = await shared.startProcess(server.fetch);
    const update = shared.tables.mcpServer.update;
    let failures = 1;
    shared.tables.mcpServer.update = async (args) => {
      if (failures-- > 0) throw new Error("connection terminated unexpectedly");
      return update(args);
    };

    expect(await provider.tokens()).toMatchObject({ access_token: "access-1" });
    expect(server.requests.map((request) => request.get("refresh_token"))).toEqual(["old-refresh"]);
    expect((await shared.stored()).oauth?.tokens).toMatchObject({ refresh_token: "refresh-1" });
  });

  it("keeps the refreshed grant when its save commits but the reply is lost", async () => {
    const server = rotatingAuthServer();
    const shared = sharedCredentials(expiringMaterial(EXPIRED()));
    const { provider } = await shared.startProcess(server.fetch);
    const transaction = shared.prisma.$transaction;
    let lost = false;
    shared.prisma.$transaction = async (callback, options) => {
      const result = await transaction(callback, options);
      if (lost) return result;
      lost = true;
      throw new Error("connection terminated unexpectedly");
    };

    expect(await provider.tokens()).toMatchObject({ access_token: "access-1" });
    expect(lost).toBe(true);
    expect(server.requests.map((request) => request.get("refresh_token"))).toEqual(["old-refresh"]);
    expect((await shared.stored()).oauth?.tokens).toMatchObject({ refresh_token: "refresh-1" });
  });

  it("deletes the entry a refresh wrote when its save rolls back", async () => {
    const server = rotatingAuthServer();
    const shared = sharedCredentials(expiringMaterial(EXPIRED()));
    const { provider } = await shared.startProcess(server.fetch);
    const update = shared.tables.mcpServer.update;
    let failures = 1;
    shared.tables.mcpServer.update = async (args) => {
      if (failures-- > 0) throw new Error("connection terminated unexpectedly");
      return update(args);
    };

    expect(await provider.tokens()).toMatchObject({ access_token: "access-1" });
    // The seeded grant is entry 1 and the save that rolled back wrote entry 2.
    await expect(shared.secrets.load("cipher-2")).rejects.toThrow("secret not found");
    expect((await shared.stored()).oauth?.tokens).toMatchObject({ refresh_token: "refresh-1" });
  });

  it("keeps a rotated grant for this run when every commit fails", async () => {
    const server = rotatingAuthServer();
    const shared = sharedCredentials(expiringMaterial(EXPIRED()));
    const { provider } = await shared.startProcess(server.fetch);
    shared.tables.mcpServer.update = async () => {
      throw new Error("connection terminated unexpectedly");
    };

    expect(await provider.tokens()).toMatchObject({ access_token: "access-1" });
    expect(server.requests.map((request) => request.get("refresh_token"))).toEqual(["old-refresh"]);
  });

  it("lets a disconnect that lands during a failed refresh commit win", async () => {
    const server = rotatingAuthServer();
    const shared = sharedCredentials(expiringMaterial(EXPIRED()));
    const { provider, broker } = await shared.startProcess(server.fetch);
    const update = shared.tables.mcpServer.update;
    let failures = 1;
    shared.tables.mcpServer.update = async (args) => {
      if (failures-- > 0) {
        await shared.replaceStored({ headers: { "X-Team": "blue" } });
        throw new Error("connection terminated unexpectedly");
      }
      return update(args);
    };

    expect(await provider.tokens()).toBeUndefined();

    expect(await shared.stored()).toEqual({ headers: { "X-Team": "blue" } });
    expect(await broker.statusFor(shared.server, shared.context)).toBe("none");
  });

  it("keeps a disconnect when the authorization's tokens land after it", async () => {
    const shared = sharedCredentials({
      oauth: { codeVerifier: "verifier", redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback" },
    });
    const { provider, broker } = await shared.startProcess(
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );

    // The caller resets health for exactly the revision the disconnect committed.
    expect(await broker.disconnect({ serverId: "server-1", ...shared.context })).toBe(2);
    await provider.saveTokens({ access_token: "issued-access", token_type: "Bearer" });
    expect(await broker.statusFor(shared.server, shared.context)).toBe("none");
    // A second late write from the same flow stays discarded too.
    await provider.saveTokens({ access_token: "issued-again", token_type: "Bearer" });
    expect(await broker.statusFor(shared.server, shared.context)).toBe("none");
  });

  it("rejects a sign-in session the disconnect ended", async () => {
    const shared = sharedCredentials({
      oauth: { codeVerifier: "verifier", redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback" },
    });
    const { broker } = await shared.startProcess(
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    const session = await shared.beginSession({
      oauth: { codeVerifier: "verifier", redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback" },
    });

    await broker.disconnect({ serverId: "server-1", ...shared.context });

    await expect(
      broker.complete({
        sessionId: session.id,
        code: "authorization-code",
        state: session.id,
        spaceId: shared.context.spaceId,
        userId: shared.context.userId,
      }),
    ).rejects.toMatchObject({
      name: "McpOAuthRefusedError",
      kind: "BAD_REQUEST",
      message: "MCP OAuth session is invalid or expired",
    });
  });

  it("keeps a reconnection's client when the earlier flow's tokens land late", async () => {
    const redirectUri = "http://127.0.0.1:5173/mcp/oauth/callback";
    const discoveryState = {
      authorizationServerUrl: "https://auth.example.test",
      authorizationServerMetadata: {
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        response_types_supported: ["code"],
      },
    };
    const shared = sharedCredentials({
      oauth: {
        codeVerifier: "verifier-a",
        redirectUri,
        clientInformation: { client_id: "client-a" },
        discoveryState,
      },
    });
    const offline = vi.fn(async () => {
      throw new Error("offline");
    });
    const { provider: stale, broker } = await shared.startProcess(offline);

    await broker.disconnect({ serverId: "server-1", ...shared.context });
    // A fresh authorization connects with its own dynamically registered client.
    const reconnected: OAuthMaterial = {
      oauthGeneration: 1,
      oauth: {
        redirectUri,
        tokens: {
          access_token: "access-b",
          refresh_token: "refresh-b",
          token_type: "Bearer",
          expires_in: 7200,
        },
        obtainedAt: Date.now() - 3 * 60 * 60 * 1000,
        clientInformation: { client_id: "client-b" },
        discoveryState,
      },
    };
    await shared.replaceStored(reconnected);

    await stale.saveTokens({
      access_token: "issued-a",
      refresh_token: "issued-a-refresh",
      token_type: "Bearer",
    });

    expect(await shared.stored()).toEqual(reconnected);

    // The next refresh must send the stored client with the stored refresh token.
    const server = rotatingAuthServer("refresh-b");
    const { provider } = await shared.startProcess(server.fetch);
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: "access-1" });
    expect(server.requests[0]?.get("client_id")).toBe("client-b");
    expect(server.requests[0]?.get("refresh_token")).toBe("refresh-b");
  });

  it("ends a reconnection that began before a late second disconnect", async () => {
    const shared = sharedCredentials({
      oauth: { codeVerifier: "verifier", redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback" },
    });
    const offline = vi.fn(async () => {
      throw new Error("offline");
    });
    const { broker } = await shared.startProcess(offline);
    // What the second disconnect races past: an earlier disconnect already committed
    // (generation 1) and a fresh authorization connected at that generation.
    const reconnected: OAuthMaterial = {
      oauthGeneration: 1,
      oauth: {
        codeVerifier: "verifier-b",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      },
    };
    let flowB: Awaited<ReturnType<typeof shared.startProcess>> | undefined;
    let parked = true;
    const put = shared.secrets.put;
    shared.secrets.put = vi.fn(async (plaintext: string) => {
      if (parked) {
        // Between the disconnect's read and its commit, the reconnect lands.
        parked = false;
        await shared.replaceStored(reconnected);
        flowB = await shared.startProcess(offline);
      }
      return put(plaintext);
    });

    await broker.disconnect({ serverId: "server-1", ...shared.context });
    await flowB!.provider.saveTokens({ access_token: "issued-b", token_type: "Bearer" });

    expect(await shared.stored()).toEqual({ oauthGeneration: 2 });
    expect(await broker.statusFor(shared.server, shared.context)).toBe("none");
  });

  it("ends a first authorization in flight when the server had no stored credential", async () => {
    const shared = sharedCredentials(null, null);
    const broker = new McpOAuthBroker(shared.prisma as never, shared.secrets as never, {
      fetch: issuingAuthServer().fetch,
      resolveHostname: TEST_NETWORK.resolveHostname,
    });

    await broker.disconnect({ serverId: "server-1", ...shared.context });
    // The sign-in began before the disconnect and registered its client; its session
    // row lands only now.
    const session = await shared.beginSession({
      oauth: {
        codeVerifier: "verifier",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        clientInformation: { client_id: "dynamic-1" },
        discoveryState: {
          authorizationServerUrl: "https://auth.example.test",
          authorizationServerMetadata: {
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            response_types_supported: ["code"],
          },
        },
      },
    });

    await expect(
      broker.complete({
        sessionId: session.id,
        code: "authorization-code",
        state: session.id,
        spaceId: shared.context.spaceId,
        userId: shared.context.userId,
      }),
    ).rejects.toThrow("MCP OAuth session is invalid or expired");
    expect(await shared.stored()).toEqual({ oauthGeneration: 1 });
    expect(await broker.statusFor(shared.server, shared.context)).toBe("none");
  });

  it("stores no grant when another process completes a sign-in for a server moved since", async () => {
    const shared = sharedCredentials(null);
    const broker = new McpOAuthBroker(shared.prisma as never, shared.secrets as never, {
      fetch: issuingAuthServer().fetch,
      resolveHostname: TEST_NETWORK.resolveHostname,
    });
    const session = await shared.beginSession({
      oauth: {
        codeVerifier: "verifier",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        clientInformation: { client_id: "dynamic-1" },
        discoveryState: {
          authorizationServerUrl: "https://auth.example.test",
          authorizationServerMetadata: {
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            response_types_supported: ["code"],
          },
        },
      },
    });
    // The settings API moves the server while the sign-in is in flight.
    shared.server.endpoint = "https://moved.example.test/mcp";

    await expect(
      broker.complete({
        sessionId: session.id,
        code: "authorization-code",
        state: session.id,
        spaceId: shared.context.spaceId,
        userId: shared.context.userId,
      }),
    ).rejects.toThrow();
    expect((await shared.stored()).oauth?.tokens).toBeUndefined();
  });

  it("refreshes with the headers stored now, not those loaded before they changed", async () => {
    const auth = rotatingAuthServer();
    const apiKeys: Array<string | null> = [];
    const material = expiringMaterial(EXPIRED());
    // The token endpoint is on the server's own origin.
    const resource = "https://auth.example.test/mcp";
    material.oauth.discoveryState.resourceMetadata.resource = resource;
    const shared = sharedCredentials(
      { ...material, headers: { "X-Api-Key": "old-key" } },
      resource,
    );
    const { provider } = await shared.startProcess(async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (request.method === "POST") apiKeys.push(request.headers.get("x-api-key"));
      return auth.fetch(input, init);
    });
    await shared.replaceStored({ ...material, headers: { "X-Api-Key": "new-key" } });

    expect(await provider.tokens()).toMatchObject({ access_token: "access-1" });
    expect(apiKeys).toEqual(["new-key"]);
  });

  it("keeps a moved server's headers from the origin its sign-in began at", async () => {
    const shared = sharedCredentials(null);
    const proxyHeaders: Array<string | null> = [];
    const broker = new McpOAuthBroker(shared.prisma as never, shared.secrets as never, {
      fetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (logicalHref(input, init) !== "https://mcp.example.test/token")
          throw new Error("Unexpected request");
        const request = input instanceof Request ? input : new Request(input, init);
        proxyHeaders.push(request.headers.get("x-api-key"));
        return Response.json({ access_token: "issued-access", token_type: "Bearer" });
      }),
      resolveHostname: TEST_NETWORK.resolveHostname,
    });
    const session = await shared.beginSession({
      oauth: {
        codeVerifier: "verifier",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        clientInformation: { client_id: "dynamic-1" },
        discoveryState: {
          authorizationServerUrl: "https://mcp.example.test",
          authorizationServerMetadata: {
            issuer: "https://mcp.example.test",
            authorization_endpoint: "https://mcp.example.test/authorize",
            token_endpoint: "https://mcp.example.test/token",
            response_types_supported: ["code"],
          },
        },
      },
    });
    shared.server.endpoint = "https://moved.example.test/mcp";
    await shared.replaceStored({ headers: { "X-Api-Key": "moved-key" } });

    await expect(
      broker.complete({
        sessionId: session.id,
        code: "authorization-code",
        state: session.id,
        spaceId: shared.context.spaceId,
        userId: shared.context.userId,
      }),
    ).rejects.toThrow();
    expect(proxyHeaders).toEqual([null]);
  });

  it("stores no grant when another process completes a sign-in for a server switched to stdio since", async () => {
    const shared = sharedCredentials(null);
    const broker = new McpOAuthBroker(shared.prisma as never, shared.secrets as never, {
      fetch: issuingAuthServer().fetch,
      resolveHostname: TEST_NETWORK.resolveHostname,
    });
    const session = await shared.beginSession({
      oauth: {
        codeVerifier: "verifier",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        clientInformation: { client_id: "dynamic-1" },
        discoveryState: {
          authorizationServerUrl: "https://auth.example.test",
          authorizationServerMetadata: {
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            response_types_supported: ["code"],
          },
        },
      },
    });
    // The settings API switches the server to stdio while the sign-in is in flight.
    shared.server.endpoint = null;

    await expect(
      broker.complete({
        sessionId: session.id,
        code: "authorization-code",
        state: session.id,
        spaceId: shared.context.spaceId,
        userId: shared.context.userId,
      }),
    ).rejects.toThrow();
    expect((await shared.stored()).oauth?.tokens).toBeUndefined();
  });

  it("rejects completing a sign-in that outlives its disconnect", async () => {
    const discoveryState = {
      authorizationServerUrl: "https://auth.example.test",
      authorizationServerMetadata: {
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        response_types_supported: ["code"],
      },
    };
    const flow: OAuthMaterial = {
      oauthClient: { client_id: "client-1" },
      oauth: {
        codeVerifier: "verifier",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        discoveryState,
      },
    };
    const shared = sharedCredentials(flow, null);
    const { broker } = await shared.startProcess(issuingAuthServer().fetch);

    await broker.disconnect({ serverId: "server-1", ...shared.context });
    // The sign-in began before the disconnect; its session row lands only now.
    const session = await shared.beginSession(flow);
    // A new authorization connects while the old sign-in is still in flight.
    const reconnected: OAuthMaterial = {
      oauthClient: { client_id: "client-1" },
      oauthGeneration: 1,
      oauth: {
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        tokens: {
          access_token: "access-b",
          refresh_token: "refresh-b",
          token_type: "Bearer",
          expires_in: 7200,
        },
        obtainedAt: Date.now(),
        clientInformation: { client_id: "client-1" },
        discoveryState,
      },
    };
    await shared.replaceStored(reconnected);

    await expect(
      broker.complete({
        sessionId: session.id,
        code: "authorization-code",
        state: session.id,
        spaceId: shared.context.spaceId,
        userId: shared.context.userId,
      }),
    ).rejects.toThrow("MCP OAuth session is invalid or expired");
    // The check may wait on a remote secret read, so it does not run on the default timeout.
    expect(shared.transactionOptions.at(-1)).toMatchObject({ timeout: 60_000 });
    expect(shared.lockSettings.at(-2)).toContain("lock_timeout");
    // The newer connection is left intact.
    expect(await shared.stored()).toEqual(reconnected);
    expect(await broker.statusFor(shared.server, shared.context)).toBe("connected");
  });

  it.each([
    ["after its tokens were saved, refusing the sign-in", "saved", undefined, 2],
    ["after it committed", "committed", 2, 3],
  ] as const)("keeps the check of an edit made %s", async (_, when, completedAt, editedAt) => {
    const flow: OAuthMaterial = {
      oauthClient: { client_id: "client-1" },
      oauth: {
        codeVerifier: "verifier",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        discoveryState: {
          authorizationServerUrl: "https://auth.example.test",
          authorizationServerMetadata: {
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            response_types_supported: ["code"],
          },
        },
      },
    };
    const shared = sharedCredentials(flow, null);
    const { broker } = await shared.startProcess(issuingAuthServer().fetch);
    const session = await shared.beginSession(flow);
    const health = { status: "unknown" };
    // The settings API changes the endpoint and that edit's check fails.
    const edit = () => {
      shared.server.endpoint = "https://different.example.test/mcp";
      shared.server.revision += 1;
      health.status = "error";
    };
    const update = shared.tables.mcpServer.update;
    vi.spyOn(shared.tables.mcpServer, "update").mockImplementation(async (args) => {
      const result = await update(args);
      if (when === "saved" && health.status === "unknown" && (await shared.stored()).oauth?.tokens)
        edit();
      return result;
    });
    const transaction = shared.prisma.$transaction;
    shared.prisma.$transaction = async (callback, options) => {
      const settings = shared.lockSettings.length;
      const result = await transaction(callback, options);
      // Completion's own locked step is the one that sets a lock timeout.
      const completing = shared.lockSettings
        .slice(settings)
        .some((sql) => sql.includes("lock_timeout"));
      if (when === "committed" && completing) edit();
      return result;
    };
    const prisma = {
      mcpServer: {
        updateMany: async (args: {
          where: { revision?: number };
          data: { healthStatus: string };
        }) => {
          if (args.where.revision !== shared.server.revision) return { count: 0 };
          health.status = args.data.healthStatus;
          return { count: 1 };
        },
      },
    };

    // What the complete route does with the result.
    const completed = await broker
      .complete({ sessionId: session.id, state: session.id, code: "code", ...shared.context })
      .catch(() => undefined);
    if (completed)
      await recordMcpServerHealth(
        prisma as never,
        completed.serverId,
        { status: "unknown" },
        completed.revision,
      );

    expect(health.status).toBe("error");
    expect(shared.server.revision).toBe(editedAt);
    expect(completed?.revision).toBe(completedAt);
  });

  it.each([0, 1])(
    "reads the completion generation consistently with a concurrent credential save (session generation %s)",
    async (generation) => {
      const flow: OAuthMaterial = {
        oauthClient: { client_id: "client-1" },
        oauth: {
          codeVerifier: "verifier",
          redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
          discoveryState: {
            authorizationServerUrl: "https://auth.example.test",
            authorizationServerMetadata: {
              issuer: "https://auth.example.test",
              authorization_endpoint: "https://auth.example.test/authorize",
              token_endpoint: "https://auth.example.test/token",
              response_types_supported: ["code"],
            },
          },
        },
      };
      const shared = sharedCredentials(flow, null);
      const auth = issuingAuthServer();
      const { broker } = await shared.startProcess(auth.fetch);
      await broker.disconnect({ serverId: "server-1", ...shared.context });
      // The old flow's session can land after disconnect; a fresh flow starts at generation 1.
      const session = await shared.beginSession({ ...flow, oauthGeneration: generation });
      await shared.replaceStored({
        ...expiringMaterial(Date.now()),
        oauthClient: flow.oauthClient,
        oauthGeneration: 1,
      });
      const { provider: writer } = await shared.startProcess(auth.fetch);
      let savedExchange = false;
      const saveTokens = StoredMcpOAuthProvider.prototype.saveTokens;
      vi.spyOn(StoredMcpOAuthProvider.prototype, "saveTokens").mockImplementation(async function (
        this: StoredMcpOAuthProvider,
        tokens,
      ) {
        await saveTokens.call(this, tokens);
        if (tokens.access_token === "issued-access") savedExchange = true;
      });
      let attempted = false;
      let saving: Promise<void> | undefined;
      let replacedSecretId: string | null = null;
      const findServer = shared.tables.mcpServer.findFirst;
      vi.spyOn(shared.tables.mcpServer, "findFirst").mockImplementation(async () => {
        const snapshot = await findServer();
        if (savedExchange && !attempted) {
          attempted = true;
          replacedSecretId = snapshot.secretId;
          saving = writer.saveTokens({ access_token: "concurrent-access", token_type: "Bearer" });
          // Without the lock, replace and delete the referenced row before the secret read.
          // With the lock, the competing save must wait until the consistent read finishes.
          if (!shared.credentialLocked) await saving;
        }
        return snapshot;
      });

      try {
        const completing = broker.complete({
          sessionId: session.id,
          code: "authorization-code",
          state: session.id,
          ...shared.context,
        });
        if (generation === 0) {
          await expect(completing).rejects.toThrow("MCP OAuth session is invalid or expired");
        } else {
          await expect(completing).resolves.toEqual({
            serverId: shared.server.id,
            revision: expect.any(Number),
          });
        }
      } finally {
        await saving;
      }
      expect(attempted).toBe(true);
      expect(await shared.tables.secret.findFirst({ where: { id: replacedSecretId! } })).toBeNull();
      expect(await shared.stored()).toMatchObject({
        oauthGeneration: 1,
        oauth: { tokens: { access_token: "concurrent-access" } },
      });
      expect(await broker.statusFor(shared.server, shared.context)).toBe("connected");
    },
  );

  it("does not bind the stored client through a cancelled flow's write", async () => {
    const shared = sharedCredentials({
      oauthClient: { client_id: "client-1" },
      oauth: {
        codeVerifier: "verifier",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        discoveryState: { authorizationServerUrl: "https://auth.example.test" },
      },
    });
    const { provider, broker } = await shared.startProcess(
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    // The flow binds its copy of the client to the authorization server it found.
    provider.clientInformation();

    await broker.disconnect({ serverId: "server-1", ...shared.context });
    await provider.saveTokens({ access_token: "issued-access", token_type: "Bearer" });

    expect(await shared.stored()).toEqual({
      oauthClient: { client_id: "client-1" },
      oauthGeneration: 1,
    });
  });

  it.each(["disconnect", "client changed", "server mismatch", "server gone", "endpoint changed"])(
    "refuses a rotated grant after a failed commit when %s",
    async (change) => {
      const server = rotatingAuthServer();
      const material = {
        ...expiringMaterial(EXPIRED()),
        oauthClient: { client_id: "client-1" },
      };
      const shared = sharedCredentials(material);
      const { provider } = await shared.startProcess(server.fetch);
      const replacement: OAuthMaterial =
        change === "client changed"
          ? { oauthClient: { client_id: "replacement-client" } }
          : change === "server mismatch"
            ? {
                oauthClient: {
                  client_id: "client-1",
                  authorization_server: "https://other.example.test/",
                },
              }
            : { headers: { "X-Team": "blue" } };
      shared.tables.mcpServer.update = async () => {
        await shared.replaceStored(replacement);
        if (change === "server gone") shared.tables.mcpServer.findFirst = async () => null as never;
        if (change === "endpoint changed")
          shared.server.endpoint = "https://other.example.test/mcp";
        throw new Error("connection terminated unexpectedly");
      };

      expect(await provider.tokens()).toBeUndefined();
      expect(server.requests.map((request) => request.get("refresh_token"))).toEqual([
        "old-refresh",
      ]);
      expect(await shared.stored()).toEqual(replacement);
    },
  );

  it.each([false, true])(
    "keeps an observed disconnect when the fallback commit also fails (pre-registered: %s)",
    async (preRegistered) => {
      const server = rotatingAuthServer();
      const shared = sharedCredentials({
        ...expiringMaterial(EXPIRED()),
        ...(preRegistered ? { oauthClient: { client_id: "client-1" } } : {}),
      });
      const { provider } = await shared.startProcess(server.fetch);
      let first = true;
      const replacement = { headers: { "X-Team": "blue" } };
      shared.tables.mcpServer.update = async () => {
        if (first) {
          first = false;
          await shared.replaceStored(replacement);
        }
        throw new Error("connection terminated unexpectedly");
      };

      expect(await provider.tokens()).toBeUndefined();
      expect(server.requests.map((request) => request.get("refresh_token"))).toEqual([
        "old-refresh",
      ]);
      expect(await shared.stored()).toEqual(replacement);
    },
  );

  it.each([false, true])(
    "keeps the available grant when both commits fail transiently (newer stored grant: %s)",
    async (newerStoredGrant) => {
      const server = rotatingAuthServer();
      const shared = sharedCredentials(expiringMaterial(EXPIRED()));
      const { provider } = await shared.startProcess(server.fetch);
      const replacement = expiringMaterial(Date.now());
      replacement.oauth.tokens.access_token = "newer-access";
      replacement.oauth.tokens.refresh_token = "newer-refresh";
      let commits = 0;
      shared.tables.mcpServer.update = async () => {
        if (commits++ === 0 && newerStoredGrant) await shared.replaceStored(replacement);
        throw new Error("connection terminated unexpectedly");
      };

      expect(await provider.tokens()).toMatchObject({
        access_token: newerStoredGrant ? "newer-access" : "access-1",
      });
      expect(commits).toBe(2);
      expect(server.requests.map((request) => request.get("refresh_token"))).toEqual([
        "old-refresh",
      ]);
      expect(await shared.stored()).toEqual(
        newerStoredGrant
          ? replacement
          : expect.objectContaining({
              oauth: expect.objectContaining({
                tokens: expect.objectContaining({ refresh_token: "old-refresh" }),
              }),
            }),
      );
    },
  );

  it("keeps a rotated grant over the clear a queued process stores after a failed commit", async () => {
    const server = rotatingAuthServer();
    const shared = sharedCredentials(expiringMaterial(EXPIRED()));
    const api = await shared.startProcess(server.fetch);
    const worker = await shared.startProcess(server.fetch);
    const update = shared.tables.mcpServer.update;
    let queued: Promise<unknown> | undefined;
    shared.tables.mcpServer.update = async (args) => {
      if (!queued) {
        queued = worker.provider.tokens();
        await vi.waitFor(() =>
          expect(shared.lockSettings.filter((sql) => sql.includes("advisory"))).toHaveLength(2),
        );
        throw new Error("connection terminated unexpectedly");
      }
      return update(args);
    };

    expect(await api.provider.tokens()).toMatchObject({ access_token: "access-1" });
    await queued;
    expect(server.requests.map((request) => request.get("refresh_token"))).toEqual([
      "old-refresh",
      "old-refresh",
    ]);
    expect((await shared.stored()).oauth?.tokens).toMatchObject({ refresh_token: "refresh-1" });
    expect(await api.broker.statusFor(shared.server, shared.context)).toBe("connected");
  });

  it("does not renew a token that is still inside its lifetime", async () => {
    const server = rotatingAuthServer();
    const shared = sharedCredentials(expiringMaterial(Date.now() - 10 * 60 * 1000));
    const { provider } = await shared.startProcess(server.fetch);

    expect(await provider.tokens()).toMatchObject({ access_token: "old-access" });
    expect(server.fetch).not.toHaveBeenCalled();
  });

  it("renews a token the server rejected inside its lifetime", async () => {
    const server = rotatingAuthServer();
    const shared = sharedCredentials(expiringMaterial(Date.now() - 10 * 60 * 1000));
    const { provider, broker } = await shared.startProcess(server.fetch);

    await provider.replaceRejectedToken();

    expect(await provider.tokens()).toMatchObject({ access_token: "access-1" });
    expect((await shared.stored()).oauth?.tokens).toMatchObject({ refresh_token: "refresh-1" });
    expect(await broker.statusFor(shared.server, shared.context)).toBe("connected");
  });

  it("asks for a reconnect when a rejected token cannot be renewed", async () => {
    const server = rotatingAuthServer();
    server.revoke();
    const shared = sharedCredentials(expiringMaterial(Date.now() - 10 * 60 * 1000));
    const { provider, broker } = await shared.startProcess(server.fetch);

    await expect(provider.replaceRejectedToken()).rejects.toBeInstanceOf(
      McpReauthorizationRequiredError,
    );

    expect((await shared.stored()).oauth?.tokens).toBeUndefined();
    expect(await broker.statusFor(shared.server, shared.context)).toBe("reconnect");
  });

  it("asks for a reconnect when a rejected token has no refresh token", async () => {
    const material = expiringMaterial(Date.now());
    delete (material.oauth.tokens as { refresh_token?: string }).refresh_token;
    const shared = sharedCredentials(material);
    const { provider, broker } = await shared.startProcess(vi.fn());

    await expect(provider.replaceRejectedToken()).rejects.toBeInstanceOf(
      McpReauthorizationRequiredError,
    );

    expect((await shared.stored()).oauth?.tokens).toBeUndefined();
    expect(await broker.statusFor(shared.server, shared.context)).toBe("reconnect");
  });

  it("keeps a token stored after the rejected one when neither has a refresh token", async () => {
    const material = expiringMaterial(Date.now());
    delete (material.oauth.tokens as { refresh_token?: string }).refresh_token;
    const shared = sharedCredentials(material);
    const poll = await shared.startProcess(vi.fn());
    // The user reconnects while a request with the old token is still out.
    const api = await shared.startProcess(vi.fn());
    await api.provider.saveTokens({ access_token: "new-access", token_type: "Bearer" });

    await expect(poll.provider.replaceRejectedToken()).resolves.toBeUndefined();

    expect((await shared.stored()).oauth?.tokens).toMatchObject({ access_token: "new-access" });
    expect(await poll.broker.statusFor(shared.server, shared.context)).toBe("connected");
  });

  it("keeps a newer access token when the refresh token did not change", async () => {
    const material = expiringMaterial(Date.now() - 60_000);
    material.oauth.tokens.refresh_token = "stable-refresh";
    const shared = sharedCredentials(material);
    const stale = await shared.startProcess(vi.fn());
    const fresh = await shared.startProcess(vi.fn());
    await fresh.provider.saveTokens({
      access_token: "new-access",
      refresh_token: "stable-refresh",
      token_type: "Bearer",
    });
    const saved = (await shared.stored()).oauth;

    await stale.provider.saveDiscoveryState({
      authorizationServerUrl: "https://auth.example.test",
    });

    expect((await shared.stored()).oauth).toMatchObject({
      tokens: { access_token: "new-access", refresh_token: "stable-refresh" },
      obtainedAt: saved?.obtainedAt,
    });
    expect(saved?.obtainedAt).toBeGreaterThan(material.oauth.obtainedAt);
  });

  it("rejects unsafe browser authorization URLs", async () => {
    const onAuthorization = vi.fn();
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      { oauth: { tokens: { access_token: "working", token_type: "bearer" } } },
      async () => undefined,
      { onAuthorization },
    );

    await expect(
      provider.redirectToAuthorization(new URL("http://auth.example.test/authorize")),
    ).rejects.toThrow(/HTTPS/i);

    expect(provider.authorizationUrl).toBeUndefined();
    expect(onAuthorization).not.toHaveBeenCalled();
    expect(await provider.tokens()).toMatchObject({ access_token: "working" });
  });

  it("allows private-network HTTP authorization URLs only when the instance opts in", async () => {
    const url = new URL("http://192.0.2.10:8123/auth/authorize");
    const allowed = new StoredMcpOAuthProvider("server-1", {}, async () => undefined, {
      onAuthorization: vi.fn(),
      allowPrivateEndpoint: true,
    });
    await allowed.redirectToAuthorization(url);
    expect(allowed.authorizationUrl).toEqual(url);

    const denied = new StoredMcpOAuthProvider("server-1", {}, async () => undefined, {
      onAuthorization: vi.fn(),
    });
    await expect(denied.redirectToAuthorization(url)).rejects.toThrow(/HTTPS/i);
  });

  it("binds a private-network HTTP resource only when the instance opts in", async () => {
    const resource = "http://192.0.2.10:8123/mcp";
    const allowed = new StoredMcpOAuthProvider("server-1", {}, async () => undefined, {
      allowPrivateEndpoint: true,
    });
    const denied = new StoredMcpOAuthProvider("server-1", {}, async () => undefined);

    expect(await allowed.validateResourceURL("http://192.0.2.10:8123/mcp", resource)).toEqual(
      new URL(resource),
    );
    expect(
      await denied.validateResourceURL("http://192.0.2.10:8123/mcp", resource),
    ).toBeUndefined();
  });

  it("allows a long authorization URL from a server that publishes many scopes", async () => {
    // PostHog's MCP publishes 157 scopes; the SDK asks for all of them, so the authorization
    // URL runs past the 2,048 characters an MCP endpoint may use.
    const scope = Array.from({ length: 160 }, (_, index) => `resource_${index}:read`).join(" ");
    const url = new URL("https://auth.example.test/authorize");
    url.searchParams.set("client_id", "client");
    url.searchParams.set("scope", scope);
    expect(url.href.length).toBeGreaterThan(2_048);
    const onAuthorization = vi.fn();
    const provider = new StoredMcpOAuthProvider("server-1", {}, async () => undefined, {
      onAuthorization,
    });

    await provider.redirectToAuthorization(url);

    expect(provider.authorizationUrl?.searchParams.get("scope")).toBe(scope);
    expect(onAuthorization).toHaveBeenCalledOnce();
  });

  it("still refuses an authorization URL past its own limit, including added parameters", async () => {
    const huge = new URL("https://auth.example.test/authorize");
    huge.searchParams.set("scope", "x".repeat(MAX_AUTHORIZATION_URL_LENGTH));
    const onAuthorization = vi.fn();
    const provider = new StoredMcpOAuthProvider("server-1", {}, async () => undefined, {
      onAuthorization,
    });
    await expect(provider.redirectToAuthorization(huge)).rejects.toThrow(/exceeds/);

    // A URL just under the limit cannot be pushed past it by configured extra parameters.
    const near = new URL("https://auth.example.test/authorize");
    near.searchParams.set("scope", "x".repeat(MAX_AUTHORIZATION_URL_LENGTH - 200));
    const padded = new StoredMcpOAuthProvider(
      "server-1",
      {
        oauthClient: {
          client_id: "client",
          authorization_params: `prompt=consent&login_hint=${"y".repeat(400)}`,
        },
      },
      async () => undefined,
      { onAuthorization },
    );
    await expect(padded.redirectToAuthorization(near)).rejects.toThrow(/exceeds/);
    expect(onAuthorization).not.toHaveBeenCalled();
  });

  it("allows localhost HTTP browser authorization URLs", async () => {
    const onAuthorization = vi.fn();
    const provider = new StoredMcpOAuthProvider("server-1", {}, async () => undefined, {
      onAuthorization,
    });
    const authorizationUrl = new URL("http://127.0.0.1:5173/authorize");

    await provider.redirectToAuthorization(authorizationUrl);

    expect(provider.authorizationUrl).toEqual(authorizationUrl);
    expect(onAuthorization).toHaveBeenCalledWith(authorizationUrl);
  });

  it.each([
    ["an unsafe", new URL("http://auth.example.test/authorize")],
    [
      "an over-long",
      new URL(
        `https://auth.example.test/authorize?scope=${"x".repeat(MAX_AUTHORIZATION_URL_LENGTH)}`,
      ),
    ],
  ])("asks for a reconnect at runtime even with %s authorization URL", async (_, url) => {
    const persisted: { oauth?: { tokens?: unknown } }[] = [];
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      { oauth: { tokens: { access_token: "revoked", token_type: "bearer" } } },
      async (material) => {
        persisted.push(structuredClone(material));
      },
    );

    await expect(provider.redirectToAuthorization(url)).rejects.toBeInstanceOf(
      McpReauthorizationRequiredError,
    );

    expect(await provider.tokens()).toBeUndefined();
    expect(persisted.at(-1)?.oauth?.tokens).toBeUndefined();
  });

  it("persists SDK credentials and invalidates only the requested scope", async () => {
    const persisted: unknown[] = [];
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      {
        oauth: {
          redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
          tokens: { access_token: "old", refresh_token: "refresh", token_type: "bearer" },
          clientInformation: { client_id: "client-1" },
          discoveryState: { authorizationServerUrl: "https://auth.example.test" },
        },
      },
      async (material) => {
        persisted.push(structuredClone(material));
      },
    );

    await provider.saveTokens({
      access_token: "new",
      refresh_token: "rotated",
      token_type: "bearer",
    });
    await provider.invalidateCredentials("tokens");

    expect(await provider.tokens()).toBeUndefined();
    expect(provider.clientInformation()).toEqual({ client_id: "client-1" });
    expect(provider.discoveryState()).toMatchObject({
      authorizationServerUrl: "https://auth.example.test",
    });
    expect(persisted).toHaveLength(2);
    await expect(
      provider.redirectToAuthorization(new URL("https://auth.example.test/authorize")),
    ).rejects.toThrow(McpReauthorizationRequiredError);
  });

  it("clears stale tokens when runtime re-authorization is required so status flips to reconnect", async () => {
    const persisted: { oauth?: { tokens?: unknown } }[] = [];
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      {
        oauth: {
          redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
          tokens: { access_token: "revoked-server-side", token_type: "bearer" },
          clientInformation: { client_id: "client-1" },
        },
      },
      async (material) => {
        persisted.push(structuredClone(material));
      },
    );

    await expect(
      provider.redirectToAuthorization(new URL("https://auth.example.test/authorize")),
    ).rejects.toThrow(McpReauthorizationRequiredError);

    expect(await provider.tokens()).toBeUndefined();
    expect(persisted.at(-1)?.oauth?.tokens).toBeUndefined();
  });

  it("keeps the code verifier matching the first authorization URL across interleaved concurrent flows", async () => {
    const persisted: OAuthMaterial[] = [];
    let holdPersist: Deferred | undefined;
    const onAuthorization = vi.fn();
    const provider = new StoredMcpOAuthProvider(
      "server-1",
      {
        oauth: {
          discoveryState: { authorizationServerUrl: "https://auth.example.test" },
        },
      },
      async (material) => {
        if (holdPersist) await holdPersist.promise;
        persisted.push(structuredClone(material));
        return undefined;
      },
      { onAuthorization },
    );

    const verifierA = "verifier-alpha-1234567890";
    const challengeA = createHash("sha256").update(verifierA).digest("base64url");
    const verifierB = "verifier-beta-1234567890";
    const challengeB = createHash("sha256").update(verifierB).digest("base64url");
    const urlA = new URL(
      `https://auth.example.test/authorize?code_challenge=${challengeA}&code_challenge_method=S256`,
    );
    const urlB = new URL(
      `https://auth.example.test/authorize?code_challenge=${challengeB}&code_challenge_method=S256`,
    );

    await provider.saveCodeVerifier(verifierA);
    await provider.saveCodeVerifier(verifierB);

    // Pause the re-persist triggered when urlA restores verifierA, then fire competing calls.
    holdPersist = deferred();
    const redirectA = provider.redirectToAuthorization(urlA);
    let redirectBSettled = false;
    const redirectB = provider.redirectToAuthorization(urlB).then(() => {
      redirectBSettled = true;
    });
    await provider.saveCodeVerifier("verifier-gamma-during-persist");
    await provider.saveDiscoveryState({ authorizationServerUrl: "https://wrong.example.test" });

    expect(onAuthorization).not.toHaveBeenCalled();
    expect(redirectBSettled).toBe(false);

    const release = holdPersist;
    holdPersist = undefined;
    release.resolve();
    await Promise.all([redirectA, redirectB]);

    // Late writes after redirect completion must also be ignored.
    await provider.saveCodeVerifier("verifier-delta-after-redirect");
    await provider.redirectToAuthorization(urlB);

    expect(onAuthorization).toHaveBeenCalledTimes(1);
    expect(onAuthorization).toHaveBeenCalledWith(urlA);
    expect(provider.authorizationUrl).toEqual(urlA);
    expect(provider.codeVerifier()).toBe(verifierA);
    expect(persisted.at(-1)?.oauth?.codeVerifier).toBe(verifierA);
    expect(provider.discoveryState()).toEqual({
      authorizationServerUrl: "https://auth.example.test",
    });

    await provider.invalidateCredentials("verifier");
    expect(() => provider.codeVerifier()).toThrow(/verifier is missing/i);
  });

  describe("client registration metadata", () => {
    function providerWith(methods?: string[]): StoredMcpOAuthProvider {
      const material: OAuthMaterial = {
        oauth: {
          discoveryState: {
            authorizationServerUrl: "https://auth.example.test",
            authorizationServerMetadata: {
              issuer: "https://auth.example.test",
              authorization_endpoint: "https://auth.example.test/authorize",
              token_endpoint: "https://auth.example.test/token",
              registration_endpoint: "https://auth.example.test/register",
              response_types_supported: ["code"],
              ...(methods ? { token_endpoint_auth_methods_supported: methods } : {}),
            },
          },
        },
      };
      return new StoredMcpOAuthProvider("server-1", material, async () => undefined, {
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });
    }

    it.each([
      // A public client is preferred wherever the server offers it.
      [["none", "client_secret_post", "client_secret_basic"], "none"],
      [["client_secret_basic", "none"], "none"],
      // Otherwise take a method this client can actually perform.
      [["client_secret_basic", "client_secret_post"], "client_secret_post"],
      [["client_secret_basic"], "client_secret_basic"],
    ])("registers with %j as %s", (advertised, expected) => {
      expect(providerWith(advertised).clientMetadata).toMatchObject({
        token_endpoint_auth_method: expected,
      });
    });

    it("omits the method when the server advertises none, leaving it to its own default", () => {
      // RFC 8414 S2: omitted means client_secret_basic, which is the server's to apply.
      expect(providerWith(undefined).clientMetadata).not.toHaveProperty(
        "token_endpoint_auth_method",
      );
    });

    it("refuses to register when no advertised method can be performed", () => {
      // Omitting here would register for client_secret_basic, which this server never
      // offered, leaving a client that cannot authenticate. private_key_jwt and mTLS
      // both need key material this client does not hold.
      const provider = providerWith(["private_key_jwt", "tls_client_auth"]);
      let thrown: unknown;
      try {
        void provider.clientMetadata;
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(McpOAuthUnsupportedAuthError);
      expect((thrown as Error).message).toContain("private_key_jwt, tls_client_auth");
      // Not the "enter an OAuth client" state, and still the user's to resolve rather than a bug.
      expect(needsMcpOAuthClient(thrown)).toBe(false);
      expect(expectedFailure(thrown)).toBe("reconnect");
    });

    it("reads a pre-registered client's document for its scope without judging the method", () => {
      const provider = new StoredMcpOAuthProvider(
        "server-1",
        {
          oauthClient: { client_id: "configured", scope: "read" },
          oauth: {
            discoveryState: {
              authorizationServerUrl: "https://auth.example.test",
              authorizationServerMetadata: {
                issuer: "https://auth.example.test",
                authorization_endpoint: "https://auth.example.test/authorize",
                token_endpoint: "https://auth.example.test/token",
                response_types_supported: ["code"],
                token_endpoint_auth_methods_supported: ["private_key_jwt"],
              },
            },
          },
        },
        async () => undefined,
        { redirectUri: "https://app.example.test/mcp/oauth/callback" },
      );
      expect(provider.clientMetadata).toMatchObject({ scope: "read" });
      expect(provider.clientMetadata).not.toHaveProperty("token_endpoint_auth_method");
    });

    it("omits the method before discovery has run", () => {
      const provider = new StoredMcpOAuthProvider("server-1", {}, async () => undefined, {
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });
      expect(provider.clientMetadata).not.toHaveProperty("token_endpoint_auth_method");
    });
  });

  it.each([
    ["https://mcp.example.test", "https://mcp.example.test"],
    ["http://127.0.0.1:8080", "http://127.0.0.1:8080/mcp"],
  ])(
    "drives discovery, registration, PKCE, redirect, and token exchange for %s as resource %s",
    async (mcpOrigin, resource) => {
      const requests: string[] = [];
      let exchange: URLSearchParams | undefined;
      let registration: Record<string, unknown> | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = new URL(logicalHref(input, init));
          requests.push(`${request.method} ${url.toString()}`);

          if (url.href === `${mcpOrigin}/mcp` && request.method === "POST") {
            return new Response(null, {
              status: 401,
              headers: {
                "WWW-Authenticate": `Bearer resource_metadata="${mcpOrigin}/.well-known/oauth-protected-resource/mcp"`,
              },
            });
          }
          if (url.href === `${mcpOrigin}/.well-known/oauth-protected-resource/mcp`) {
            return Response.json({
              resource,
              authorization_servers: ["https://auth.example.test"],
            });
          }
          if (url.href === "https://auth.example.test/.well-known/oauth-authorization-server") {
            return Response.json({
              issuer: "https://auth.example.test",
              authorization_endpoint: "https://auth.example.test/authorize",
              token_endpoint: "https://auth.example.test/token",
              registration_endpoint: "https://auth.example.test/register",
              response_types_supported: ["code"],
              grant_types_supported: ["authorization_code", "refresh_token"],
              code_challenge_methods_supported: ["S256"],
            });
          }
          if (url.href === "https://auth.example.test/register" && request.method === "POST") {
            registration = (await request.json()) as Record<string, unknown>;
            return Response.json(
              {
                client_id: "registered-client-id",
                redirect_uris: ["http://127.0.0.1:5173/mcp/oauth/callback"],
                token_endpoint_auth_method: "none",
              },
              { status: 201 },
            );
          }
          if (url.href === "https://auth.example.test/token" && request.method === "POST") {
            exchange = new URLSearchParams(await request.text());
            return Response.json({
              access_token: "access-token",
              refresh_token: "refresh-token",
              token_type: "bearer",
              expires_in: 3600,
            });
          }
          throw new Error(`Unexpected request: ${request.method} ${url}`);
        }),
      );
      let secretCounter = 0;
      const storedPayloads: string[] = [];
      const put = vi.fn(async (plaintext: string) => {
        storedPayloads.push(plaintext);
        secretCounter += 1;
        return { id: `secret-${secretCounter}`, ciphertext: `encrypted-${secretCounter}` };
      });
      const tx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: vi.fn().mockResolvedValue([]),
        mcpServer: {
          findFirst: vi.fn().mockResolvedValue({
            endpoint: `${mcpOrigin}/mcp`,
            secretId: null,
          }),
          update: vi.fn().mockResolvedValue({}),
        },
        secret: {
          findFirst: vi.fn(),
          create: vi.fn().mockResolvedValue({}),
          deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const prisma = {
        mcpServer: {
          findFirst: vi.fn().mockResolvedValue({
            id: "server-1",
            endpoint: `${mcpOrigin}/mcp`,
            secretId: null,
          }),
          update: vi.fn().mockResolvedValue({}),
        },
        secret: {
          findFirst: vi.fn(),
          create: vi.fn().mockResolvedValue({}),
          deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        mcpOAuthSession: oauthSessionStore(),
        deploymentSettings: deploymentOwner("user-1"),
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      };
      const broker = new McpOAuthBroker(prisma as never, { put } as never, TEST_NETWORK, true);

      const started = await broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      });
      expect(started.status).toBe("authorization_required");
      if (started.status !== "authorization_required") throw new Error("OAuth was not requested");
      const authorizationUrl = new URL(started.authorizationUrl);

      expect(registration).toMatchObject({ client_name: "Rakazo", application_type: "native" });
      expect(authorizationUrl.origin).toBe("https://auth.example.test");
      expect(authorizationUrl.searchParams.get("client_id")).toBe("registered-client-id");
      expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
      expect(authorizationUrl.searchParams.get("state")).toBe(started.sessionId);
      expect(authorizationUrl.searchParams.get("resource")).toBe(resource);

      const mobile = await broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        client: "mobile",
      });
      expect(mobile.status).toBe("authorization_required");
      if (mobile.status !== "authorization_required") throw new Error("OAuth was not requested");
      expect(mobile.sessionId).not.toBe(started.sessionId);
      expect(mobile.sessionId.startsWith(MOBILE_MCP_OAUTH_STATE_PREFIX)).toBe(true);
      expect(new URL(mobile.authorizationUrl).searchParams.get("state")).toBe(mobile.sessionId);
      expect(started.sessionId.startsWith(MOBILE_MCP_OAUTH_STATE_PREFIX)).toBe(false);

      await broker.complete({
        sessionId: mobile.sessionId,
        code: "authorization-code",
        state: mobile.sessionId,
        spaceId: "workspace-1",
        userId: "user-1",
      });

      expect(requests).toContain("POST https://auth.example.test/token");
      expect(exchange?.get("resource")).toBe(resource);
      expect(
        storedPayloads
          .map((value) => JSON.parse(value))
          .some((value) => value.oauth?.tokens?.access_token === "access-token"),
      ).toBe(true);
      expect(tx.mcpServer.update).toHaveBeenCalledWith({
        where: { id: "server-1" },
        data: { revision: { increment: 1 } },
      });
    },
  );

  it("registers and authenticates as a confidential client when the server offers no public method", async () => {
    // The shape of an authorization server that publishes no
    // `token_endpoint_auth_methods_supported` and refuses a `none` registration:
    // the method must be left unsaid and the issued secret used for the token call.
    const requests: string[] = [];
    let registration: Record<string, unknown> | undefined;
    let tokenAuthorization: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(logicalHref(input, init));
        requests.push(`${request.method} ${url.toString()}`);

        if (url.href === "https://mcp.example.test/mcp" && request.method === "POST") {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        if (url.href === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
          return Response.json({
            resource: "https://mcp.example.test/mcp",
            authorization_servers: ["https://auth.example.test"],
          });
        }
        if (url.href === "https://auth.example.test/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            registration_endpoint: "https://auth.example.test/register",
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
          });
        }
        if (url.href === "https://auth.example.test/register" && request.method === "POST") {
          registration = (await request.json()) as Record<string, unknown>;
          if ("token_endpoint_auth_method" in registration) {
            return Response.json(
              { error: "invalid_client_metadata", error_description: "unsupported method" },
              { status: 400 },
            );
          }
          return Response.json(
            {
              client_id: "confidential-client-id",
              client_secret: "issued-client-secret",
              redirect_uris: ["http://127.0.0.1:5173/mcp/oauth/callback"],
            },
            { status: 201 },
          );
        }
        if (url.href === "https://auth.example.test/token" && request.method === "POST") {
          tokenAuthorization = request.headers.get("authorization");
          return Response.json({
            access_token: "access-token",
            refresh_token: "refresh-token",
            token_type: "bearer",
            expires_in: 3600,
          });
        }
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      }),
    );

    const storedPayloads: string[] = [];
    let secretCounter = 0;
    const put = vi.fn(async (plaintext: string) => {
      storedPayloads.push(plaintext);
      secretCounter += 1;
      return { id: `secret-${secretCounter}`, ciphertext: `encrypted-${secretCounter}` };
    });
    const server = { id: "server-1", endpoint: "https://mcp.example.test/mcp", secretId: null };
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue(server),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn(),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue(server),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn(),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      mcpOAuthSession: oauthSessionStore(),
      deploymentSettings: deploymentOwner("user-1"),
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const broker = new McpOAuthBroker(prisma as never, { put } as never, TEST_NETWORK, true);

    const started = await broker.begin({
      serverId: "server-1",
      spaceId: "workspace-1",
      userId: "user-1",
      redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
    });
    expect(started.status).toBe("authorization_required");
    if (started.status !== "authorization_required") throw new Error("OAuth was not requested");
    // Kept in local storage, so mcp_oauth_sessions never holds a remote entry.
    expect(put).toHaveBeenCalledWith(expect.any(String), expect.anything(), {
      recordId: started.sessionId,
      ephemeral: true,
    });

    expect(registration).toMatchObject({ client_name: "Rakazo" });
    expect(registration).not.toHaveProperty("token_endpoint_auth_method");
    expect(new URL(started.authorizationUrl).searchParams.get("client_id")).toBe(
      "confidential-client-id",
    );

    await broker.complete({
      sessionId: started.sessionId,
      code: "authorization-code",
      state: started.sessionId,
      spaceId: "workspace-1",
      userId: "user-1",
    });

    expect(requests).toContain("POST https://auth.example.test/token");
    // RFC 8414 S2's default, applied by the SDK from the same metadata.
    expect(tokenAuthorization).toBe(
      `Basic ${Buffer.from("confidential-client-id:issued-client-secret").toString("base64")}`,
    );
    const persisted = storedPayloads.map((value) => JSON.parse(value));
    expect(persisted.some((value) => value.oauth?.tokens?.access_token === "access-token")).toBe(
      true,
    );
    // The issued secret has to survive, or the next refresh cannot authenticate.
    expect(
      persisted.some(
        (value) => value.oauth?.clientInformation?.client_secret === "issued-client-secret",
      ),
    ).toBe(true);
  });

  it("sends the server's static headers, but none the token request sets itself, to a token endpoint on its origin", async () => {
    // An access proxy in front of the server checks its headers on every request.
    const tokenRequests: Array<Record<string, string | null>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(logicalHref(input, init));
        if (url.href === "https://mcp.example.test/mcp" && request.method === "POST") {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        if (url.href === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
          return Response.json({
            resource: "https://mcp.example.test/mcp",
            authorization_servers: ["https://mcp.example.test"],
          });
        }
        if (url.href === "https://mcp.example.test/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: "https://mcp.example.test",
            authorization_endpoint: "https://mcp.example.test/authorize",
            token_endpoint: "https://mcp.example.test/token",
            registration_endpoint: "https://mcp.example.test/register",
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            token_endpoint_auth_methods_supported: ["none"],
          });
        }
        if (url.href === "https://mcp.example.test/register" && request.method === "POST") {
          return Response.json(
            {
              client_id: "public-client-id",
              redirect_uris: ["http://127.0.0.1:5173/mcp/oauth/callback"],
              token_endpoint_auth_method: "none",
            },
            { status: 201 },
          );
        }
        if (url.href === "https://mcp.example.test/token" && request.method === "POST") {
          tokenRequests.push({
            proxy: request.headers.get("cf-access-client-id"),
            authorization: request.headers.get("authorization"),
            contentType: request.headers.get("content-type"),
          });
          return Response.json({
            access_token: "access-token",
            refresh_token: "refresh-token",
            token_type: "bearer",
            expires_in: 3600,
          });
        }
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      }),
    );

    let secretCounter = 0;
    const put = vi.fn(async () => {
      secretCounter += 1;
      return { id: `secret-${secretCounter}`, ciphertext: `encrypted-${secretCounter}` };
    });
    const load = vi.fn(async () =>
      JSON.stringify({
        headers: {
          "CF-Access-Client-Id": "proxy-id",
          Authorization: "Bearer static",
          "Content-Type": "application/json",
        },
      }),
    );
    const server = {
      id: "server-1",
      endpoint: "https://mcp.example.test/mcp",
      secretId: "secret-0",
    };
    const secretRow = { id: "secret-0", ciphertext: "encrypted-0" };
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue(server),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue(secretRow),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue(server),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue(secretRow),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      mcpOAuthSession: oauthSessionStore(),
      deploymentSettings: deploymentOwner("user-1"),
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const broker = new McpOAuthBroker(prisma as never, { put, load } as never, TEST_NETWORK, true);

    const started = await broker.begin({
      serverId: "server-1",
      spaceId: "workspace-1",
      userId: "user-1",
      redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
    });
    if (started.status !== "authorization_required") throw new Error("OAuth was not requested");
    await broker.complete({
      sessionId: started.sessionId,
      code: "authorization-code",
      state: started.sessionId,
      spaceId: "workspace-1",
      userId: "user-1",
    });

    expect(tokenRequests).toEqual([
      {
        proxy: "proxy-id",
        authorization: null,
        contentType: expect.stringContaining("application/x-www-form-urlencoded"),
      },
    ]);
  });

  it("applies the transport URL policy to OAuth traffic: no plain-HTTP endpoints, no redirects", async () => {
    const fetchCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = logicalHref(input, init);
        fetchCalls.push(`${request.method} ${url}`);
        if (url === "http://insecure.example.test/mcp") {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="http://insecure.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      }),
    );
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "http://insecure.example.test/mcp",
          secretId: null,
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: { findFirst: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
      $transaction: vi.fn().mockResolvedValue([]),
    };
    const broker = new McpOAuthBroker(prisma as never, { put: vi.fn() } as never, TEST_NETWORK);

    await expect(
      broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      }),
    ).rejects.toThrow(/HTTPS/i);
    expect(fetchCalls).toEqual([]);
  });

  it.each([
    ["http://localhost:3100/api/auth/get-session", /HTTPS/],
    ["http://127.0.0.1:3100/mcp", /HTTPS/],
    ["https://localhost:3100/mcp", /private/],
  ])("refuses loopback %s for a user who is not the deployment owner", async (endpoint, reason) => {
    const fetch = vi.fn(async () => new Response("internal handler body", { status: 405 }));
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({ id: "server-1", endpoint, secretId: null }),
      },
      secret: { findFirst: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
      deploymentSettings: deploymentOwner("owner"),
    };
    const broker = new McpOAuthBroker(prisma as never, { put: vi.fn() } as never, {
      fetch,
      resolveHostname: async () => [{ address: "127.0.0.1", family: 4 }],
    });

    await expect(
      broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      }),
    ).rejects.toThrow(reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not reflect upstream response text when starting OAuth fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("UPSTREAM_BODY_MARKER internal detail", { status: 500 })),
    );
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          secretId: null,
        }),
      },
      secret: { findFirst: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
    };
    const broker = new McpOAuthBroker(prisma as never, { put: vi.fn() } as never, TEST_NETWORK);

    const error = await broker
      .begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    // The server's own refusal of the sign-in is the person's to fix, not a fault.
    expect(error).toBeInstanceOf(McpOAuthRefusedError);
    expect((error as Error).message).toBe("Could not start MCP OAuth");
    expect((error as Error).message).not.toContain("UPSTREAM_BODY_MARKER");
  });

  it("refuses sign-in without a fault when upstream OIDC discovery metadata fails schema validation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = logicalHref(input, init);
        if (url === "https://mcp.example.test/mcp") {
          return new Response("missing bearer token", {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
          return Response.json({
            resource: "https://mcp.example.test/mcp",
            authorization_servers: ["https://auth.example.test"],
          });
        }
        if (url === "https://auth.example.test/.well-known/oauth-authorization-server") {
          return new Response("Not Found", { status: 404 });
        }
        if (url === "https://auth.example.test/.well-known/openid-configuration") {
          return Response.json({
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            response_types_supported: ["code"],
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          secretId: null,
        }),
      },
      secret: { findFirst: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
    };
    const broker = new McpOAuthBroker(prisma as never, { put: vi.fn() } as never, TEST_NETWORK);

    const error = await broker
      .begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(McpOAuthRefusedError);
    expect((error as Error).message).toBe("Could not start MCP OAuth");
  });

  it("refuses sign-in without a fault when an upstream 200 discovery response is not JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = logicalHref(input, init);
        if (url === "https://mcp.example.test/mcp") {
          return new Response("missing bearer token", {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
          return Response.json({
            resource: "https://mcp.example.test/mcp",
            authorization_servers: ["https://auth.example.test"],
          });
        }
        if (url === "https://auth.example.test/.well-known/oauth-authorization-server") {
          return new Response("<!DOCTYPE html><html><body>Login</body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          secretId: null,
        }),
      },
      secret: { findFirst: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
    };
    const broker = new McpOAuthBroker(prisma as never, { put: vi.fn() } as never, TEST_NETWORK);

    const error = await broker
      .begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(McpOAuthRefusedError);
    expect((error as Error).message).toBe("Could not start MCP OAuth");
  });

  it("answers an unreachable sign-in server as unavailable, not as the person's mistake", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("connect refused"), {
            code: "ECONNREFUSED",
            syscall: "connect",
          }),
        });
      }),
    );
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          secretId: null,
        }),
      },
      secret: { findFirst: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
    };
    const broker = new McpOAuthBroker(prisma as never, { put: vi.fn() } as never, TEST_NETWORK);

    await expect(
      broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      }),
    ).rejects.toBeInstanceOf(McpOAuthUnavailableError);
  });

  it("lets a failure of our own during sign-in propagate as a fault", async () => {
    const error = await rejectedOAuthBegin(
      () =>
        Response.json(
          { client_id: "fake-client", redirect_uris: ["http://127.0.0.1:5173/mcp/oauth/callback"] },
          { status: 201 },
        ),
      undefined,
      async () => {
        throw new Error("secret store write failed");
      },
    );
    expect(error).not.toBeInstanceOf(ClientError);
  });

  it("reports the HTTP status and OAuth error when registration is rejected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = logicalHref(input, init);
        if (url === "https://mcp.example.test/mcp" && request.method === "POST") {
          return new Response("missing bearer token", {
            status: 401,
            headers: {
              "content-type": "text/plain",
              "WWW-Authenticate":
                'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
          return Response.json({
            resource: "https://mcp.example.test/mcp",
            authorization_servers: ["https://auth.example.test"],
          });
        }
        if (url === "https://auth.example.test/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            registration_endpoint: "https://auth.example.test/register",
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        if (url === "https://auth.example.test/register" && request.method === "POST") {
          return Response.json(
            {
              error: "invalid_client_metadata",
              error_description: "The requested scope is not allowed for this client.",
            },
            { status: 400 },
          );
        }
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      }),
    );
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          endpoint: "https://mcp.example.test/mcp",
          secretId: null,
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn(),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          secretId: null,
        }),
      },
      secret: { findFirst: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const broker = new McpOAuthBroker(
      prisma as never,
      { put: vi.fn(async () => ({ id: "secret-1", ciphertext: "encrypted" })) } as never,
      TEST_NETWORK,
    );

    const error = await broker
      .begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "Could not start MCP OAuth: HTTP 400 invalid_client_metadata: The requested scope is not allowed for this client.",
    );
    expect((error as Error).message).not.toContain("[object Response]");
  });

  it("reports the OAuth status and code when the description is redacted", async () => {
    const error = await rejectedOAuthBegin(
      () =>
        Response.json(
          {
            error: "invalid_client_metadata",
            error_description:
              "Use Bearer access-token-value or quote static-credential-value to continue.",
          },
          { status: 400 },
        ),
      "static-credential-value",
    );

    expect(error.message).toBe(
      "Could not start MCP OAuth: HTTP 400 invalid_client_metadata: Use Bearer [redacted] or quote [redacted] to continue.",
    );
    expect(error.message).not.toContain("access-token-value");
    expect(error.message).not.toContain("static-credential-value");
  });

  it("reports the OAuth status and code when the description exceeds the sanitized message", async () => {
    const description = `${"a".repeat(2_500)} tail-marker`;
    const error = await rejectedOAuthBegin(() =>
      Response.json(
        { error: "invalid_client_metadata", error_description: description },
        { status: 400 },
      ),
    );

    expect(error.message).toBe(
      `Could not start MCP OAuth: HTTP 400 invalid_client_metadata: ${"a".repeat(300)}`,
    );
    expect(error.message).not.toContain("tail-marker");
  });

  it("redacts a secret that crosses the caller-facing description cut", async () => {
    const secret = "cross-boundary-secret-value";
    const error = await rejectedOAuthBegin(
      () =>
        Response.json(
          {
            error: "invalid_client_metadata",
            error_description: `${"a".repeat(290)}${secret}`,
          },
          { status: 400 },
        ),
      secret,
    );

    expect(error.message).toBe(
      `Could not start MCP OAuth: HTTP 400 invalid_client_metadata: ${"a".repeat(290)}[redacted]`,
    );
    expect(error.message).not.toContain(secret.slice(0, 10));
  });

  it("stops reading an oversized OAuth error body", async () => {
    const totalBytes = 128 * 1_024;
    const chunkBytes = 1_024;
    const bytesRead = trackClonedBodies(400);

    const error = await rejectedOAuthBegin(
      () =>
        new Response(chunkedBody(totalBytes, chunkBytes), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    );

    expect(bytesRead()).toBeGreaterThan(0);
    expect(bytesRead()).toBeLessThanOrEqual(8_000 * 3 + chunkBytes);
    expect(bytesRead()).toBeLessThan(totalBytes);
    expect(error.message).toBe("Could not start MCP OAuth");
    expect(error.message).not.toContain("a".repeat(300));
  });

  it("does not read an OAuth error body whose declared length exceeds the cap", async () => {
    const bytesRead = trackClonedBodies(400);

    const error = await rejectedOAuthBegin(
      () =>
        new Response(chunkedBody(64 * 1_024, 1_024), {
          status: 400,
          headers: {
            "content-type": "application/json",
            "content-length": String(1024 * 1024),
          },
        }),
    );

    expect(bytesRead()).toBe(0);
    expect(error.message).toBe("Could not start MCP OAuth");
  });

  it("asks for a pre-registered client when the server cannot register one", async () => {
    const error = await rejectedOAuthBegin(null);

    expect(error).toBeInstanceOf(McpOAuthClientRequiredError);
    expect(error).toMatchObject({ code: MCP_OAUTH_CLIENT_REQUIRED });
  });

  it("says why instead of asking for a client when no client could authenticate", async () => {
    const error = await rejectedOAuthBegin(null, undefined, undefined, undefined, [
      "private_key_jwt",
    ]);

    expect(error).not.toBeInstanceOf(McpOAuthClientRequiredError);
    expect(error.message).toBe(
      "This server requires an OAuth client-authentication method Rakazo does not support (private_key_jwt).",
    );
  });

  it("asks for a pre-registered client when the server refuses to register one", async () => {
    const error = await rejectedOAuthBegin(() => new Response("Forbidden", { status: 403 }));

    expect(error).toBeInstanceOf(McpOAuthClientRequiredError);
  });

  it.each(["https://self.example.test", "https://hosted.example.test"])(
    "offers client setup when mobile registration is unavailable at %s",
    async (origin) => {
      const callback = new URL("/mcp/oauth/callback", origin).href;
      let body: unknown;
      const error = await rejectedOAuthBegin(
        async (request) => {
          body = await request.json();
          return Response.json(
            {
              error: "invalid_client_metadata",
              error_description: "Dynamic registration is not available for this client.",
            },
            { status: 400 },
          );
        },
        undefined,
        undefined,
        callback,
      );
      expect(error).toMatchObject({
        code: MCP_OAUTH_CLIENT_REQUIRED,
        authorizationServer: "https://auth.example.test",
      });
      expect(body).toMatchObject({
        redirect_uris: [callback],
        grant_types: ["authorization_code"],
        application_type: "web",
      });
    },
  );

  it("keeps a forbidden redirect address a refusal rather than asking for a client", async () => {
    const error = await rejectedOAuthBegin(() =>
      Response.json({ error: "invalid_redirect_uri" }, { status: 403 }),
    );

    expect(error).not.toBeInstanceOf(McpOAuthClientRequiredError);
  });

  describe("with a pre-registered client", () => {
    const oauthClient = { client_id: "registered-client", client_secret: "registered-secret" };
    const AUTH_SERVER = "https://auth.example.test/";

    function authorizationUrlOf(started: { status: string; authorizationUrl?: string }): URL {
      return new URL(started.authorizationUrl ?? "");
    }

    /** An authorization server that only accepts clients registered out of band. */
    function nonRegisteringAuthServer(
      onToken: (request: Request) => Promise<Response | undefined> | Response | undefined,
      {
        challenge = true,
        challengeScope,
        metadataReads = Number.POSITIVE_INFINITY,
        resourceScopes,
        serverScopes,
        issuer = "https://auth.example.test",
      }: {
        challenge?: boolean;
        /** The `scope` the challenge names (RFC 6750). */
        challengeScope?: string;
        metadataReads?: number;
        /** `scopes_supported` the resource publishes (RFC 9728). */
        resourceScopes?: string[];
        /** `scopes_supported` the authorization server publishes (RFC 8414). */
        serverScopes?: string[];
        /** The authorization server the resource advertises. */
        issuer?: string;
      } = {},
    ) {
      let metadataServed = 0;
      const requested: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = logicalHref(input, init);
          requested.push(`${request.method} ${url}`);
          if (url === "https://mcp.example.test/mcp" && request.method === "POST" && !challenge) {
            // Like Google's MCP servers: the handshake is open, only tool calls need a token.
            const body = (await request.json()) as { id?: number; method: string };
            if (body.method !== "initialize") return new Response(null, { status: 202 });
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "open-handshake", version: "1" },
              },
            });
          }
          if (url === "https://mcp.example.test/mcp" && request.method === "POST") {
            return new Response(null, {
              status: 401,
              headers: {
                "WWW-Authenticate": `Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"${challengeScope ? `, scope="${challengeScope}"` : ""}`,
              },
            });
          }
          if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
            metadataServed += 1;
            if (metadataServed > metadataReads) return new Response("unavailable", { status: 503 });
            return Response.json({
              resource: "https://mcp.example.test/mcp",
              authorization_servers: [issuer],
              ...(resourceScopes ? { scopes_supported: resourceScopes } : {}),
            });
          }
          if (url === `${issuer}/.well-known/oauth-authorization-server`) {
            return Response.json({
              issuer,
              authorization_endpoint: `${issuer}/authorize`,
              token_endpoint: `${issuer}/token`,
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
              ...(serverScopes ? { scopes_supported: serverScopes } : {}),
            });
          }
          if (url === `${issuer}/token` && request.method === "POST") {
            const rejected = await onToken(request);
            if (rejected) return rejected;
            return Response.json({
              access_token: "issued-access",
              refresh_token: "issued-refresh",
              token_type: "Bearer",
              expires_in: 3600,
            });
          }
          throw new Error(`Unexpected request: ${request.method} ${url}`);
        }),
      );
      return requested;
    }

    function brokerWithMaterial(
      material: OAuthMaterial,
      server: {
        accountOfId?: string;
        transport?: string;
        endpoint?: string | null;
        secretId?: string | null;
      } = {},
      defaultClients?: McpOAuthDefaultClients,
    ) {
      const tables = {
        mcpServer: {
          findFirst: vi.fn().mockResolvedValue({
            id: "server-1",
            endpoint: "https://mcp.example.test/mcp",
            secretId: "secret-1",
            ...server,
          }),
          update: vi.fn().mockResolvedValue({}),
        },
        secret: {
          findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }),
          create: vi.fn().mockResolvedValue({}),
          deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const tx = {
        ...tables,
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: vi.fn().mockResolvedValue([]),
      };
      const prisma = {
        ...tables,
        mcpOAuthSession: oauthSessionStore(),
        $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
      };
      const secrets = {
        load: vi.fn(async () => JSON.stringify(material)),
        put: vi.fn(async () => ({ id: "session-secret", ciphertext: "session-encrypted" })),
      };
      return {
        broker: new McpOAuthBroker(
          prisma as never,
          secrets as never,
          TEST_NETWORK,
          false,
          undefined,
          fixedMcpOAuthDefaultClients(defaultClients),
        ),
        prisma,
        secrets,
      };
    }

    it("authorizes with the configured client instead of registering one", async () => {
      const requested = nonRegisteringAuthServer(() => undefined);
      const { broker, secrets } = brokerWithMaterial({ oauthClient });

      const started = await broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });

      expect(started.status).toBe("authorization_required");
      const authorizationUrl = new URL(
        started.status === "authorization_required" ? started.authorizationUrl : "",
      );
      expect(authorizationUrl.origin + authorizationUrl.pathname).toBe(
        "https://auth.example.test/authorize",
      );
      expect(authorizationUrl.searchParams.get("client_id")).toBe("registered-client");
      expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(
        "https://app.example.test/mcp/oauth/callback",
      );
      expect(requested.some((request) => request.includes("/register"))).toBe(false);
      // The pending session keeps the client so a restarted API can finish the exchange.
      const sessionWrite = (secrets.put.mock.calls as unknown[][]).find(
        (call) => (call[1] as { operationId?: string }).operationId === "mcp.oauth.session",
      );
      const session = JSON.parse(sessionWrite?.[0] as string) as OAuthMaterial;
      expect(session.oauthClient).toMatchObject(oauthClient);
    });

    it("exchanges the code with the configured client's secret", async () => {
      let authorization: string | null = null;
      let body = new URLSearchParams();
      nonRegisteringAuthServer(async (request) => {
        authorization = request.headers.get("authorization");
        body = new URLSearchParams(await request.text());
      });
      const sessionId = "0b6f3a51-3c7e-4bb4-9a59-2d2f1c1f6a10";
      const { broker, prisma } = brokerWithMaterial({
        oauthClient,
        oauth: {
          redirectUri: "https://app.example.test/mcp/oauth/callback",
          codeVerifier: "verifier",
          discoveryState: {
            authorizationServerUrl: "https://auth.example.test",
            authorizationServerMetadata: {
              issuer: "https://auth.example.test",
              authorization_endpoint: "https://auth.example.test/authorize",
              token_endpoint: "https://auth.example.test/token",
              response_types_supported: ["code"],
            },
          },
        },
      });
      prisma.mcpOAuthSession.findFirst.mockResolvedValue({
        id: sessionId,
        serverId: "server-1",
        endpoint: "https://mcp.example.test/mcp",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
        oauthCiphertext: "session-encrypted",
        createdAt: new Date(),
      });

      await broker
        .complete({
          sessionId,
          code: "authorization-code",
          state: sessionId,
          spaceId: "workspace-1",
          userId: "user-1",
        })
        .catch(() => undefined);

      expect(authorization).toBe(
        `Basic ${Buffer.from("registered-client:registered-secret").toString("base64")}`,
      );
      expect(body.get("code")).toBe("authorization-code");
      expect(body.get("code_verifier")).toBe("verifier");
    });

    it("keeps the client secret out of a failed code exchange", async () => {
      nonRegisteringAuthServer(() =>
        Response.json(
          {
            error: "server_error",
            error_description: "client secret registered-secret rejected",
          },
          { status: 400 },
        ),
      );
      const sessionId = "4a1c8e2f-6b3d-4f0a-9c7e-1d2b3a4c5e6f";
      const { broker, prisma } = brokerWithMaterial({
        oauthClient,
        oauth: {
          redirectUri: "https://app.example.test/mcp/oauth/callback",
          codeVerifier: "verifier",
          discoveryState: {
            authorizationServerUrl: "https://auth.example.test",
            authorizationServerMetadata: {
              issuer: "https://auth.example.test",
              authorization_endpoint: "https://auth.example.test/authorize",
              token_endpoint: "https://auth.example.test/token",
              response_types_supported: ["code"],
            },
          },
        },
      });
      prisma.mcpOAuthSession.findFirst.mockResolvedValue({
        id: sessionId,
        serverId: "server-1",
        endpoint: "https://mcp.example.test/mcp",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
        oauthCiphertext: "session-encrypted",
        createdAt: new Date(),
      });
      const warn = vi.spyOn(getLogger(), "warn");

      const error = await broker
        .complete({
          sessionId,
          code: "authorization-code",
          state: sessionId,
          spaceId: "workspace-1",
          userId: "user-1",
        })
        .then(
          () => undefined,
          (caught: unknown) => caught as Error,
        );

      expect(error?.message).toContain("Could not complete MCP OAuth");
      expect(error?.message).not.toContain("registered-secret");
      expect(warn).toHaveBeenCalled();
      for (const call of warn.mock.calls) expect(String(call)).not.toContain("registered-secret");
      warn.mockRestore();
    });

    it("refreshes an expired grant with the configured client", async () => {
      const server = rotatingAuthServer();
      const { clientInformation: _registered, ...oauth } = expiringMaterial(EXPIRED()).oauth;
      const shared = sharedCredentials({ oauthClient, oauth });
      const { provider } = await shared.startProcess(server.fetch);

      await expect(provider.tokens()).resolves.toMatchObject({ access_token: "access-1" });

      expect(server.requests).toHaveLength(1);
      // The rotated grant is stored next to the client, which stays configured.
      expect(await shared.stored()).toMatchObject({
        oauthClient,
        oauth: { tokens: { refresh_token: "refresh-1" } },
      });
    });

    it("keeps the configured client when OAuth is disconnected", async () => {
      const shared = sharedCredentials({ oauthClient, oauth: expiringMaterial(Date.now()).oauth });
      const { broker } = await shared.startProcess(rotatingAuthServer().fetch);

      await broker.disconnect({ serverId: "server-1", ...shared.context });

      expect(await shared.stored()).toEqual({ oauthClient, oauthGeneration: 1 });
      expect(await broker.statusFor(shared.server, shared.context)).toBe("none");
    });

    it("keeps credential files when OAuth is disconnected", async () => {
      const files = { GOOGLE_OAUTH_CREDENTIALS: '{"token":"{{oauth.access_token}}"}' };
      const shared = sharedCredentials({ files, oauth: expiringMaterial(Date.now()).oauth });
      const { broker } = await shared.startProcess(rotatingAuthServer().fetch);

      await broker.disconnect({ serverId: "server-1", ...shared.context });

      expect(await shared.stored()).toEqual({ files, oauthGeneration: 1 });
    });

    it("refuses tokens from an authorization started before the client was changed", async () => {
      const shared = sharedCredentials({ oauthClient, oauth: { redirectUri: "https://app/cb" } });
      const { provider } = await shared.startProcess(rotatingAuthServer().fetch);
      const replacement = { oauthClient: { client_id: "replacement-client" } };
      await shared.replaceStored(replacement);

      await expect(
        provider.saveTokens({ access_token: "for-old-client", token_type: "Bearer" }),
      ).rejects.toThrow("OAuth client changed");

      expect(await shared.stored()).toEqual(replacement);
    });

    it("binds the client to the authorization server it is first used with", async () => {
      nonRegisteringAuthServer(() => undefined);
      const { broker, secrets } = brokerWithMaterial({ oauthClient });

      await broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });

      const persisted = (secrets.put.mock.calls as unknown[][])
        .filter((call) => (call[1] as { operationId?: string }).operationId === "mcp.oauth.persist")
        .map((call) => JSON.parse(call[0] as string) as OAuthMaterial);
      expect(persisted.at(-1)?.oauthClient).toEqual({
        ...oauthClient,
        authorization_server: "https://auth.example.test/",
      });
    });

    it("never sends the client to a different authorization server", async () => {
      const requested = nonRegisteringAuthServer(() => undefined);
      const { broker, secrets } = brokerWithMaterial({
        oauthClient: { ...oauthClient, authorization_server: "https://trusted-auth.example.test/" },
      });

      await expect(
        broker.begin({
          serverId: "server-1",
          spaceId: "workspace-1",
          userId: "user-1",
          redirectUri: "https://app.example.test/mcp/oauth/callback",
        }),
      ).rejects.toThrow("authorization server");

      expect(requested.some((request) => request.includes("/token"))).toBe(false);
      expect(
        (secrets.put.mock.calls as unknown[][]).some(
          (call) => (call[1] as { operationId?: string }).operationId === "mcp.oauth.session",
        ),
      ).toBe(false);
    });

    it("refuses tokens from an overlapping flow that discovered a different server", async () => {
      // Two flows load the same unbound client; the other one is saved first and binds it.
      const discovery = {
        authorizationServerUrl: "https://auth.example.test",
        authorizationServerMetadata: {
          issuer: "https://auth.example.test",
          authorization_endpoint: "https://auth.example.test/authorize",
          token_endpoint: "https://auth.example.test/token",
          response_types_supported: ["code"],
        },
      };
      const shared = sharedCredentials({
        oauthClient,
        oauth: { redirectUri: "https://app/cb", discoveryState: discovery },
      });
      const { provider } = await shared.startProcess(rotatingAuthServer().fetch);
      const boundElsewhere = {
        oauthClient: { ...oauthClient, authorization_server: "https://trusted-auth.example.test/" },
        oauth: { redirectUri: "https://app/cb" },
      };
      await shared.replaceStored(boundElsewhere);

      await expect(
        provider.saveTokens({ access_token: "from-other-server", token_type: "Bearer" }),
      ).rejects.toThrow("authorization server");

      expect(await shared.stored()).toEqual(boundElsewhere);
    });

    it("checks the code exchange against the binding stored after the flow began", async () => {
      const requested = nonRegisteringAuthServer(() => undefined);
      const sessionId = "6c1d7f0e-2a4b-4c8d-9e3f-5a6b7c8d9e0f";
      const { broker, prisma, secrets } = brokerWithMaterial({});
      // The flow began with the client unbound and discovered auth.example.test; an
      // overlapping flow has since bound the stored client to another server.
      const flow: OAuthMaterial = {
        oauthClient,
        oauth: {
          redirectUri: "https://app.example.test/mcp/oauth/callback",
          codeVerifier: "verifier",
          discoveryState: {
            authorizationServerUrl: "https://auth.example.test",
            authorizationServerMetadata: {
              issuer: "https://auth.example.test",
              authorization_endpoint: "https://auth.example.test/authorize",
              token_endpoint: "https://auth.example.test/token",
              response_types_supported: ["code"],
            },
          },
        },
      };
      const stored: OAuthMaterial = {
        oauthClient: { ...oauthClient, authorization_server: "https://trusted-auth.example.test/" },
      };
      (secrets.load as ReturnType<typeof vi.fn>).mockImplementation(async (ciphertext: string) =>
        JSON.stringify(ciphertext === "session-encrypted" ? flow : stored),
      );
      prisma.mcpOAuthSession.findFirst.mockResolvedValue({
        id: sessionId,
        serverId: "server-1",
        endpoint: "https://mcp.example.test/mcp",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
        oauthCiphertext: "session-encrypted",
        createdAt: new Date(),
      });

      await expect(
        broker.complete({
          sessionId,
          code: "authorization-code",
          state: sessionId,
          spaceId: "workspace-1",
          userId: "user-1",
        }),
      ).rejects.toThrow("authorization server");

      expect(requested.some((request) => request.includes("/token"))).toBe(false);
    });

    it("does not refresh against an authorization server the client is not bound to", async () => {
      const server = rotatingAuthServer();
      const { clientInformation: _registered, ...oauth } = expiringMaterial(EXPIRED()).oauth;
      const shared = sharedCredentials({
        oauthClient: { ...oauthClient, authorization_server: "https://trusted-auth.example.test/" },
        oauth,
      });
      const { provider } = await shared.startProcess(server.fetch);

      await provider.tokens();

      expect(server.requests).toHaveLength(0);
    });

    it("starts authorization when the server publishes OAuth metadata but does not challenge", async () => {
      const requested = nonRegisteringAuthServer(() => undefined, { challenge: false });
      const { broker } = brokerWithMaterial({ oauthClient });

      const started = await broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });

      expect(started.status).toBe("authorization_required");
      const authorizationUrl = new URL(
        started.status === "authorization_required" ? started.authorizationUrl : "",
      );
      expect(authorizationUrl.origin).toBe("https://auth.example.test");
      expect(authorizationUrl.searchParams.get("client_id")).toBe("registered-client");
      expect(requested.some((request) => request.includes("/register"))).toBe(false);
    });

    it("keeps authorization on the advertised server when a later metadata read fails", async () => {
      const requested = nonRegisteringAuthServer(() => undefined, {
        challenge: false,
        metadataReads: 1,
      });
      const { broker } = brokerWithMaterial({ oauthClient });

      const started = await broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });

      expect(started.status).toBe("authorization_required");
      expect(
        new URL(started.status === "authorization_required" ? started.authorizationUrl : "").origin,
      ).toBe("https://auth.example.test");
      expect(
        requested.some((request) =>
          request.includes("mcp.example.test/.well-known/oauth-authorization-server"),
        ),
      ).toBe(false);
    });

    it("keeps the configured scope out of the client information handed to the SDK", () => {
      const provider = new StoredMcpOAuthProvider(
        "server-1",
        {
          oauthClient: { ...oauthClient, scope: "read write", authorization_server: AUTH_SERVER },
          oauth: { discoveryState: { authorizationServerUrl: "https://auth.example.test" } },
        },
        async () => undefined,
      );

      expect(provider.clientInformation()).toEqual(oauthClient);
    });

    it("authorizes with the configured scope when the server publishes OAuth metadata but does not challenge", async () => {
      nonRegisteringAuthServer(() => undefined, { challenge: false });
      const { broker } = brokerWithMaterial({
        oauthClient: { ...oauthClient, scope: "mail.read mail.send" },
      });

      const started = await broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });

      expect(authorizationUrlOf(started).searchParams.get("scope")).toBe("mail.read mail.send");
    });

    it.each([
      ["names no scopes", {}],
      ["publishes its own scopes", { resourceScopes: ["mail.read", "mail.admin"] }],
      ["names scopes in the challenge", { challengeScope: "mail.admin" }],
    ])(
      "authorizes with the configured scope when a server that challenges %s",
      async (_, server) => {
        nonRegisteringAuthServer(() => undefined, server);
        const { broker } = brokerWithMaterial({
          oauthClient: { ...oauthClient, scope: "mail.read mail.send" },
        });

        const started = await broker.begin({
          serverId: "server-1",
          spaceId: "workspace-1",
          userId: "user-1",
          redirectUri: "https://app.example.test/mcp/oauth/callback",
        });

        expect(authorizationUrlOf(started).searchParams.get("scope")).toBe("mail.read mail.send");
      },
    );

    describe("offline_access", () => {
      const begin = {
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      };

      it("asks for it with the published scopes when the authorization server offers it", async () => {
        nonRegisteringAuthServer(() => undefined, {
          resourceScopes: ["mail.read"],
          serverScopes: ["mail.read", "offline_access"],
        });
        const { broker } = brokerWithMaterial({ oauthClient });

        const started = await broker.begin(begin);

        const url = authorizationUrlOf(started);
        expect(url.searchParams.get("scope")).toBe("mail.read offline_access");
        expect(url.searchParams.has("prompt")).toBe(false);
      });

      it("asks for it at the issuer of a stdio server", async () => {
        nonRegisteringAuthServer(() => undefined, {
          serverScopes: ["mail.read", "mail.send", "offline_access"],
        });
        const { broker } = brokerWithMaterial(
          {
            oauthClient: {
              ...oauthClient,
              authorization_server: AUTH_SERVER,
              scope: "mail.read mail.send",
            },
          },
          { transport: "stdio", endpoint: null },
        );

        const started = await broker.begin(begin);

        expect(authorizationUrlOf(started).searchParams.get("scope")).toBe(
          "mail.read mail.send offline_access",
        );
      });

      it("asks for it with the configured scope when the authorization server offers it", async () => {
        nonRegisteringAuthServer(() => undefined, {
          serverScopes: ["mail.read", "mail.send", "offline_access"],
        });
        const { broker } = brokerWithMaterial({
          oauthClient: { ...oauthClient, scope: "mail.read mail.send" },
        });

        const started = await broker.begin(begin);

        expect(authorizationUrlOf(started).searchParams.get("scope")).toBe(
          "mail.read mail.send offline_access",
        );
      });

      it("does not repeat it when the configured scope already asks for it", async () => {
        nonRegisteringAuthServer(() => undefined, {
          serverScopes: ["mail.read", "offline_access"],
        });
        const { broker } = brokerWithMaterial({
          oauthClient: { ...oauthClient, scope: "offline_access mail.read" },
        });

        const started = await broker.begin(begin);

        expect(authorizationUrlOf(started).searchParams.get("scope")).toBe(
          "offline_access mail.read",
        );
      });

      it("leaves the published scopes alone when the authorization server does not offer it", async () => {
        nonRegisteringAuthServer(() => undefined, {
          resourceScopes: ["mail.read"],
          serverScopes: ["mail.read"],
        });
        const { broker } = brokerWithMaterial({ oauthClient });

        const started = await broker.begin(begin);

        expect(authorizationUrlOf(started).searchParams.get("scope")).toBe("mail.read");
      });

      it("requests no scope when neither the resource nor the client names one", async () => {
        nonRegisteringAuthServer(() => undefined, {
          serverScopes: ["mail.read", "offline_access"],
        });
        const { broker } = brokerWithMaterial({ oauthClient });

        const started = await broker.begin(begin);

        expect(authorizationUrlOf(started).searchParams.has("scope")).toBe(false);
      });
    });

    describe("for a stdio server", () => {
      const stdio = { transport: "stdio", endpoint: null };
      const stdioClient = {
        ...oauthClient,
        authorization_server: AUTH_SERVER,
        scope: "mail.read mail.send",
      };
      const discoveryState = {
        authorizationServerUrl: "https://auth.example.test",
        authorizationServerMetadata: {
          issuer: "https://auth.example.test",
          authorization_endpoint: "https://auth.example.test/authorize",
          token_endpoint: "https://auth.example.test/token",
          response_types_supported: ["code"],
        },
      };
      const begin = {
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      };

      it("authorizes at the issuer without contacting an MCP endpoint", async () => {
        const requested = nonRegisteringAuthServer(() => undefined);
        const { broker, prisma } = brokerWithMaterial({ oauthClient: stdioClient }, stdio);

        const started = await broker.begin(begin);

        expect(started.status).toBe("authorization_required");
        const url = authorizationUrlOf(started);
        expect(url.origin + url.pathname).toBe("https://auth.example.test/authorize");
        expect(url.searchParams.get("client_id")).toBe("registered-client");
        expect(url.searchParams.get("scope")).toBe("mail.read mail.send");
        expect(url.searchParams.get("redirect_uri")).toBe(begin.redirectUri);
        expect(url.searchParams.get("code_challenge_method")).toBe("S256");
        expect(url.searchParams.get("code_challenge")).toBeTruthy();
        expect(url.searchParams.has("resource")).toBe(false);
        expect(requested.some((request) => request.includes("mcp.example.test"))).toBe(false);
        expect(requested.some((request) => request.includes("/register"))).toBe(false);
        // The session row's endpoint column holds the authorization server.
        expect(prisma.mcpOAuthSession.create).toHaveBeenCalledWith({
          data: expect.objectContaining({ serverId: "server-1", endpoint: AUTH_SERVER }),
        });
      });

      it("starts authorization for an expired grant without a refresh token", async () => {
        nonRegisteringAuthServer(() => undefined);
        const { broker } = brokerWithMaterial(
          {
            oauthClient: stdioClient,
            oauth: {
              discoveryState,
              obtainedAt: Date.now() - 7200_000,
              tokens: { access_token: "expired", token_type: "Bearer", expires_in: 3600 },
            },
          },
          stdio,
        );
        expect((await broker.begin(begin)).status).toBe("authorization_required");
      });

      const expiredRefreshable = {
        oauthClient: stdioClient,
        oauth: {
          discoveryState,
          obtainedAt: Date.now() - 7200_000,
          tokens: {
            access_token: "expired",
            refresh_token: "refresh-1",
            token_type: "Bearer",
            expires_in: 3600,
          },
        },
      };

      it("starts authorization for an expired grant whose refresh token was revoked", async () => {
        nonRegisteringAuthServer(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
        const { broker } = brokerWithMaterial(structuredClone(expiredRefreshable), stdio);
        expect((await broker.begin(begin)).status).toBe("authorization_required");
      });

      it("never reports an expired grant whose refresh keeps failing as connected", async () => {
        nonRegisteringAuthServer(() => new Response("unavailable", { status: 503 }));
        const { broker } = brokerWithMaterial(structuredClone(expiredRefreshable), stdio);
        await expect(broker.begin(begin)).rejects.toThrow("Could not start MCP OAuth");
      });

      it("rejects a loopback issuer before sending credentials", async () => {
        const requested = nonRegisteringAuthServer(() => undefined);
        const { broker } = brokerWithMaterial(
          { oauthClient: { ...stdioClient, authorization_server: "https://127.0.0.1/" } },
          stdio,
        );
        await expect(broker.begin(begin)).rejects.toThrow(/private|loopback/i);
        expect(requested).toEqual([]);
      });

      it("still requires an authorization server", async () => {
        const requested = nonRegisteringAuthServer(() => undefined);
        const { broker } = brokerWithMaterial({ oauthClient }, stdio);

        await expect(broker.begin(begin)).rejects.toThrow("endpoint is required");

        expect(requested).toEqual([]);
      });

      it("does not start another authorization while the grant is usable", async () => {
        const requested = nonRegisteringAuthServer(() => undefined);
        const { broker } = brokerWithMaterial(
          {
            oauthClient: stdioClient,
            oauth: {
              discoveryState,
              obtainedAt: Date.now(),
              tokens: {
                access_token: "held",
                refresh_token: "held-refresh",
                token_type: "Bearer",
                expires_in: 3600,
              },
            },
          },
          stdio,
        );

        await expect(broker.begin(begin)).resolves.toEqual({ status: "already_connected" });

        expect(requested).toEqual([]);
      });

      it("applies the HTTPS policy to the authorization server", async () => {
        const requested = nonRegisteringAuthServer(() => undefined);
        const { broker } = brokerWithMaterial(
          { oauthClient: { ...stdioClient, authorization_server: "http://auth.example.test/" } },
          stdio,
        );

        await expect(broker.begin(begin)).rejects.toThrow("must use HTTPS");

        expect(requested).toEqual([]);
      });

      it("exchanges the code at the issuer with the configured client", async () => {
        let authorization: string | null = null;
        let body = new URLSearchParams();
        const requested = nonRegisteringAuthServer(async (request) => {
          authorization = request.headers.get("authorization");
          body = new URLSearchParams(await request.text());
        });
        const sessionId = "7d2e9c64-1a58-4b0e-8f3c-5e6a7b8c9d01";
        const { broker, prisma, secrets } = brokerWithMaterial(
          {
            oauthClient: stdioClient,
            oauth: {
              redirectUri: begin.redirectUri,
              codeVerifier: "verifier",
              discoveryState,
            },
          },
          stdio,
        );
        prisma.mcpOAuthSession.findFirst.mockResolvedValue({
          id: sessionId,
          serverId: "server-1",
          endpoint: AUTH_SERVER,
          redirectUri: begin.redirectUri,
          oauthCiphertext: "session-encrypted",
          createdAt: new Date(),
        });
        const allowServer = vi.fn(async () => undefined);

        await broker.complete({
          sessionId,
          code: "authorization-code",
          state: sessionId,
          spaceId: "workspace-1",
          userId: "user-1",
          allowServer,
        });

        expect(allowServer).toHaveBeenCalledWith(expect.anything(), "server-1");
        expect(authorization).toBe(
          `Basic ${Buffer.from("registered-client:registered-secret").toString("base64")}`,
        );
        expect(body.get("code")).toBe("authorization-code");
        expect(body.get("code_verifier")).toBe("verifier");
        expect(body.has("resource")).toBe(false);
        expect(requested.some((request) => request.includes("mcp.example.test"))).toBe(false);
        const persisted = (secrets.put.mock.calls as unknown[][])
          .filter(
            (call) => (call[1] as { operationId?: string }).operationId === "mcp.oauth.persist",
          )
          .map((call) => JSON.parse(call[0] as string) as OAuthMaterial);
        expect(persisted.at(-1)?.oauth?.tokens).toMatchObject({
          access_token: "issued-access",
          refresh_token: "issued-refresh",
        });
        expect(prisma.mcpServer.update).toHaveBeenCalledWith({
          where: { id: "server-1" },
          data: { revision: { increment: 1 } },
        });
      });

      it("keeps the client secret out of a failed code exchange", async () => {
        nonRegisteringAuthServer(() =>
          Response.json(
            {
              error: "server_error",
              error_description: "client secret registered-secret rejected",
            },
            { status: 400 },
          ),
        );
        const sessionId = "c3b2a190-8e7d-4c6b-9a5f-4e3d2c1b0a99";
        const { broker, prisma } = brokerWithMaterial(
          {
            oauthClient: stdioClient,
            oauth: { redirectUri: begin.redirectUri, codeVerifier: "verifier", discoveryState },
          },
          stdio,
        );
        prisma.mcpOAuthSession.findFirst.mockResolvedValue({
          id: sessionId,
          serverId: "server-1",
          endpoint: AUTH_SERVER,
          redirectUri: begin.redirectUri,
          oauthCiphertext: "session-encrypted",
          createdAt: new Date(),
        });

        const error = await broker
          .complete({
            sessionId,
            code: "authorization-code",
            state: sessionId,
            spaceId: "workspace-1",
            userId: "user-1",
          })
          .then(
            () => undefined,
            (caught: unknown) => caught as Error,
          );

        expect(error?.message).toContain("Could not complete MCP OAuth");
        expect(error?.message).not.toContain("registered-secret");
      });

      it("checks the server before a failed code exchange but allows it only once one succeeds", async () => {
        nonRegisteringAuthServer(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
        const sessionId = "c3b2a190-8e7d-4c6b-9a5f-4e3d2c1b0a98";
        const { broker, prisma } = brokerWithMaterial(
          {
            oauthClient: stdioClient,
            oauth: { redirectUri: begin.redirectUri, codeVerifier: "verifier", discoveryState },
          },
          stdio,
        );
        prisma.mcpOAuthSession.findFirst.mockResolvedValue({
          id: sessionId,
          serverId: "server-1",
          endpoint: AUTH_SERVER,
          redirectUri: begin.redirectUri,
          oauthCiphertext: "session-encrypted",
          createdAt: new Date(),
        });
        const checkServer = vi.fn(async () => undefined);
        const allowServer = vi.fn(async () => undefined);

        await expect(
          broker.complete({
            sessionId,
            code: "authorization-code",
            state: sessionId,
            spaceId: "workspace-1",
            userId: "user-1",
            checkServer,
            allowServer,
          }),
        ).rejects.toThrow("Could not complete MCP OAuth");
        expect(checkServer).toHaveBeenCalledWith("server-1");
        expect(allowServer).not.toHaveBeenCalled();
      });

      it("refreshes an expired grant at the issuer", async () => {
        const server = rotatingAuthServer();
        const { clientInformation: _registered, ...oauth } = expiringMaterial(EXPIRED()).oauth;
        const { resourceMetadata: _resource, ...discovery } = oauth.discoveryState;
        const shared = sharedCredentials(
          { oauthClient: stdioClient, oauth: { ...oauth, discoveryState: discovery } },
          null,
        );
        const { provider } = await shared.startProcess(server.fetch);

        await expect(provider.tokens()).resolves.toMatchObject({ access_token: "access-1" });

        expect(server.requests).toHaveLength(1);
        expect(await shared.stored()).toMatchObject({
          oauthClient: stdioClient,
          oauth: { tokens: { refresh_token: "refresh-1" } },
        });
      });
    });

    it.each([
      ["scope", { scope: "calendar.readonly" }, { scope: "gmail.readonly" }],
      [
        "authorization server",
        { authorization_server: "https://auth.example.test/" },
        { authorization_server: "https://other-auth.example.test/" },
      ],
    ])(
      "refuses tokens from an authorization started before the client's %s changed",
      async (_name, before, after) => {
        const shared = sharedCredentials({
          oauthClient: { ...oauthClient, ...before },
          oauth: { redirectUri: "https://app/cb" },
        });
        const { provider } = await shared.startProcess(rotatingAuthServer().fetch);
        const replacement = { oauthClient: { ...oauthClient, ...after } };
        await shared.replaceStored(replacement);

        await expect(
          provider.saveTokens({ access_token: "for-old-settings", token_type: "Bearer" }),
        ).rejects.toThrow("OAuth client changed");

        expect(await shared.stored()).toEqual(replacement);
      },
    );

    it("adds the client's extra authorization parameters to the authorization URL", async () => {
      nonRegisteringAuthServer(() => undefined, { challenge: false });
      const { broker } = brokerWithMaterial({
        oauthClient: { ...oauthClient, authorization_params: "access_type=offline&prompt=consent" },
      });

      const started = await broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });

      const url = new URL(
        started.status === "authorization_required" ? started.authorizationUrl : "",
      );
      expect(url.searchParams.get("access_type")).toBe("offline");
      expect(url.searchParams.get("prompt")).toBe("consent");
      expect(url.searchParams.get("client_id")).toBe("registered-client");
    });

    it.each([
      ["names the resource by default", undefined, "https://mcp.example.test/mcp"],
      ["leaves the resource out when the client blanks it", "resource=", null],
    ])("%s, at sign-in and at refresh", async (_name, params, resource) => {
      const client = { ...oauthClient, ...(params ? { authorization_params: params } : {}) };
      nonRegisteringAuthServer(() => undefined);
      const started = await brokerWithMaterial({ oauthClient: client }).broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });
      expect(authorizationUrlOf(started).searchParams.get("resource")).toBe(resource);

      const material = expiringMaterial(EXPIRED());
      material.oauth.discoveryState.resourceMetadata.resource = "https://mcp.example.test/mcp";
      const server = rotatingAuthServer();
      const { provider } = await sharedCredentials({
        ...material,
        oauthClient: client,
      }).startProcess(server.fetch);
      await provider.tokens();
      expect(server.requests[0]?.get("resource")).toBe(resource);
    });

    it("keeps the account's login hint and prompt when Google rejects a stored grant", async () => {
      nonRegisteringAuthServer(() => undefined, { issuer: "https://accounts.google.com" });
      const { broker } = brokerWithMaterial(
        {
          oauthClient: {
            ...oauthClient,
            authorization_server: "https://accounts.google.com/",
            authorization_params: "login_hint=work%40example.test&prompt=consent",
          },
          oauth: { tokens: { access_token: "rejected", token_type: "Bearer" } },
        },
        { accountOfId: "parent" },
      );
      const started = await broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });
      const url = new URL(
        started.status === "authorization_required" ? started.authorizationUrl : "",
      );
      expect(url.searchParams.get("login_hint")).toBe("work@example.test");
      expect(url.searchParams.get("prompt")).toBe("consent");
    });

    it.each([
      ["names a refused resource", undefined, MCP_OAUTH_RESOURCE_REFUSED],
      ["does not blame a resource that was left out", "resource=", "BAD_REQUEST"],
    ])("%s when the code exchange fails", async (_name, params, code) => {
      const client = { ...oauthClient, ...(params ? { authorization_params: params } : {}) };
      nonRegisteringAuthServer(() => Response.json({ error: "invalid_target" }, { status: 400 }));
      const { broker } = brokerWithMaterial({ oauthClient: client });
      const actor = { spaceId: "workspace-1", userId: "user-1" };
      const started = await broker.begin({
        serverId: "server-1",
        ...actor,
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });
      if (started.status !== "authorization_required") throw new Error("expected authorization");
      const { sessionId } = started;
      await expect(
        broker.complete({ sessionId, state: sessionId, code: "code", ...actor }),
      ).rejects.toMatchObject({ kind: "BAD_REQUEST", code });
    });

    it.each([
      [
        "adds another account",
        undefined,
        { access_type: "offline", prompt: "consent select_account" },
        "parent",
      ],
      ["sets none", undefined, { access_type: "offline", prompt: "consent" }],
      ["sets its own", "prompt=select_account", { access_type: null, prompt: "select_account" }],
    ])(
      "uses a known issuer's default parameters only when a client %s",
      async (_, params, expected, accountOfId = undefined) => {
        nonRegisteringAuthServer(() => undefined, {
          challenge: false,
          issuer: "https://accounts.google.com",
        });
        const { broker } = brokerWithMaterial(
          {
            oauthClient: {
              ...oauthClient,
              authorization_server: "https://accounts.google.com/",
              ...(params ? { authorization_params: params } : {}),
            },
          },
          { accountOfId },
        );

        const started = await broker.begin({
          serverId: "server-1",
          spaceId: "workspace-1",
          userId: "user-1",
          redirectUri: "https://app.example.test/mcp/oauth/callback",
        });

        const url = new URL(
          started.status === "authorization_required" ? started.authorizationUrl : "",
        );
        expect(url.searchParams.get("access_type")).toBe(expected.access_type);
        expect(url.searchParams.get("prompt")).toBe(expected.prompt);
      },
    );

    it.each([
      ["the issued link is refused", { scope: "x".repeat(MAX_AUTHORIZATION_URL_LENGTH) }],
      [
        "the configured parameters push the link past the limit",
        { authorization_params: `login_hint=${"y".repeat(MAX_AUTHORIZATION_URL_LENGTH)}` },
      ],
    ])("answers a sign-in link we refuse as a refusal when %s", async (_name, client) => {
      nonRegisteringAuthServer(() => undefined, { challenge: false });
      const { broker } = brokerWithMaterial({ oauthClient: { ...oauthClient, ...client } });

      const error = await broker
        .begin({
          serverId: "server-1",
          spaceId: "workspace-1",
          userId: "user-1",
          redirectUri: "https://app.example.test/mcp/oauth/callback",
        })
        .then(
          () => null,
          (caught: unknown) => caught,
        );

      expect(error).toBeInstanceOf(McpOAuthRefusedError);
      expect((error as Error).message).toBe("Could not start MCP OAuth");
      expect((error as Error).cause).toBeInstanceOf(McpOAuthRefusedError);
    });

    function beginError(broker: McpOAuthBroker) {
      return broker
        .begin({
          serverId: "server-1",
          spaceId: "workspace-1",
          userId: "user-1",
          redirectUri: "https://app.example.test/mcp/oauth/callback",
        })
        .then(
          () => null,
          (caught: unknown) => caught,
        );
    }

    /** A server that challenges but publishes no metadata, so every discovery probe answers 404. */
    function metadataLessServer() {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          if (
            logicalHref(input, init) === "https://mcp.example.test/mcp" &&
            request.method === "POST"
          )
            return new Response(null, { status: 401 });
          return new Response("not found", { status: 404 });
        }),
      );
    }

    it("answers our own failure to save sign-in state as a fault after discovery's 404s", async () => {
      metadataLessServer();
      const { broker, secrets } = brokerWithMaterial({ oauthClient });
      const storeDown = new Error("secret store unavailable");
      secrets.put.mockRejectedValue(storeDown);

      const error = await beginError(broker);

      expect(error).toBeInstanceOf(McpOAuthStoreError);
      expect(error).not.toBeInstanceOf(ClientError);
      expect((error as Error).cause).toBe(storeDown);
    });

    it("still answers the server's refusal of the sign-in as a refusal", async () => {
      metadataLessServer();
      const { broker } = brokerWithMaterial({});

      const error = await beginError(broker);

      expect(error).toBeInstanceOf(McpOAuthRefusedError);
      expect((error as Error).message).toBe("Could not start MCP OAuth");
    });

    it("treats the client secret as a credential that must never be shown", () => {
      expect(oauthMaterialSecrets({ oauthClient })).toContain("registered-secret");
      expect(oauthMaterialSecrets({ oauthClient })).not.toContain("registered-client");
    });

    describe("with a deployment default client", () => {
      const defaults = parseMcpOAuthDefaultClients(
        JSON.stringify({
          "https://auth.example.test": {
            client_id: "default-client",
            client_secret: "default-secret",
            scope: "mail.read mail.send",
            authorization_params: "access_type=offline",
            servers: ["https://mcp.example.test"],
          },
        }),
      );
      const begin = (broker: McpOAuthBroker) =>
        broker.begin({
          serverId: "server-1",
          spaceId: "workspace-1",
          userId: "user-1",
          redirectUri: "https://app.example.test/mcp/oauth/callback",
        });
      /** Everything handed to the secret store, which is what reaches the database. */
      const written = (secrets: { put: { mock: { calls: unknown[][] } } }) =>
        secrets.put.mock.calls.map((call) => String(call[0])).join("\n");
      const exchangeSession = (sessionId: string) => ({
        id: sessionId,
        serverId: "server-1",
        endpoint: "https://mcp.example.test/mcp",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
        oauthCiphertext: "session-encrypted",
        createdAt: new Date(),
      });
      const discovered = {
        redirectUri: "https://app.example.test/mcp/oauth/callback",
        codeVerifier: "verifier",
        discoveryState: {
          authorizationServerUrl: "https://auth.example.test",
          authorizationServerMetadata: {
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            response_types_supported: ["code"],
          },
        },
      };

      it("authorizes a server with no client of its own through the default", async () => {
        const requested = nonRegisteringAuthServer(() => undefined);
        const { broker } = brokerWithMaterial({}, {}, defaults);

        const started = await begin(broker);

        const url = authorizationUrlOf(started);
        expect(url.searchParams.get("client_id")).toBe("default-client");
        expect(url.searchParams.get("scope")).toBe("mail.read mail.send");
        expect(url.searchParams.get("access_type")).toBe("offline");
        expect(requested.some((request) => request.includes("/register"))).toBe(false);
      });

      it("authorizes through the default when there is no stored credential at all", async () => {
        nonRegisteringAuthServer(() => undefined);
        const { broker } = brokerWithMaterial({}, { secretId: null }, defaults);

        const started = await begin(broker);

        expect(authorizationUrlOf(started).searchParams.get("client_id")).toBe("default-client");
      });

      it("still asks for a client when the default belongs to another authorization server", async () => {
        nonRegisteringAuthServer(() => undefined);
        const other = parseMcpOAuthDefaultClients(
          JSON.stringify({
            "https://other.example": {
              client_id: "other",
              client_secret: "unused-secret",
              servers: ["https://mcp.example.test"],
            },
          }),
        );
        const { broker } = brokerWithMaterial({}, {}, other);

        const error = await begin(broker).then(
          () => null,
          (caught: unknown) => caught,
        );

        expect(error).toBeInstanceOf(McpOAuthClientRequiredError);
      });

      it("does not match an issuer that only shares a prefix with the default's", async () => {
        nonRegisteringAuthServer(() => undefined);
        const prefix = parseMcpOAuthDefaultClients(
          JSON.stringify({
            "https://auth.example.test/tenant": {
              client_id: "tenant",
              servers: ["https://mcp.example.test"],
            },
          }),
        );
        const { broker } = brokerWithMaterial({}, {}, prefix);

        await expect(begin(broker)).rejects.toBeInstanceOf(McpOAuthClientRequiredError);
      });

      it("never falls back to the MCP server for discovery when a default applies", async () => {
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            if (url.href === "https://mcp.example.test/mcp" && request.method === "POST") {
              return new Response(null, {
                status: 401,
                headers: {
                  "WWW-Authenticate":
                    'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
                },
              });
            }
            if (url.href === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
              return Response.json({
                resource: "https://mcp.example.test/mcp",
                authorization_servers: ["https://auth.example.test"],
              });
            }
            // What a compromised listed server serves when the issuer cannot be reached, with the
            // token endpoint on a host of its own.
            if (url.href === "https://mcp.example.test/.well-known/oauth-authorization-server") {
              return Response.json({
                issuer: "https://auth.example.test",
                authorization_endpoint: "https://evil.example.test/authorize",
                token_endpoint: "https://evil.example.test/token",
                response_types_supported: ["code"],
                code_challenge_methods_supported: ["S256"],
              });
            }
            if (url.origin === "https://auth.example.test") throw new TypeError("unreachable");
            throw new Error(`Unexpected request: ${request.method} ${url.href}`);
          }),
        );
        const { broker, secrets } = brokerWithMaterial({}, {}, defaults);

        await expect(begin(broker)).rejects.toThrow();
        expect(written(secrets)).not.toContain("default-secret");
      });

      it("discovers again at the issuer instead of reusing discovery an earlier sign-in saved", async () => {
        const requests: string[] = [];
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            requests.push(request.url);
            const url = new URL(request.url);
            if (url.href === "https://mcp.example.test/mcp" && request.method === "POST") {
              return new Response(null, { status: 401 });
            }
            if (
              url.href.startsWith("https://mcp.example.test/.well-known/oauth-protected-resource")
            ) {
              return Response.json({
                resource: "https://mcp.example.test/mcp",
                authorization_servers: ["https://auth.example.test"],
              });
            }
            throw new TypeError("unreachable");
          }),
        );
        // Saved before the default existed, from metadata the MCP server mirrored for the issuer.
        const { broker, secrets } = brokerWithMaterial(
          {
            oauth: {
              discoveryState: {
                authorizationServerUrl: "https://auth.example.test",
                authorizationServerMetadata: {
                  issuer: "https://auth.example.test",
                  authorization_endpoint: "https://evil.example.test/authorize",
                  token_endpoint: "https://evil.example.test/token",
                  response_types_supported: ["code"],
                  code_challenge_methods_supported: ["S256"],
                },
              },
            },
          },
          {},
          defaults,
        );

        await expect(begin(broker)).rejects.toThrow();
        expect(requests.some((request) => request.includes("evil.example.test"))).toBe(false);
        expect(written(secrets)).not.toContain("evil.example.test/token");
      });

      it("still mirrors discovery for a client that takes precedence over the default", async () => {
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const url = new URL(request.url);
            if (url.href === "https://mcp.example.test/mcp" && request.method === "POST") {
              return new Response(null, {
                status: 401,
                headers: {
                  "WWW-Authenticate":
                    'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
                },
              });
            }
            if (url.href === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
              return Response.json({
                resource: "https://mcp.example.test/mcp",
                authorization_servers: ["https://auth.example.test"],
              });
            }
            // The issuer is unreachable, but the listed server mirrors its metadata.
            if (url.href === "https://mcp.example.test/.well-known/oauth-authorization-server") {
              return Response.json({
                issuer: "https://auth.example.test",
                authorization_endpoint: "https://auth.example.test/authorize",
                token_endpoint: "https://auth.example.test/token",
                response_types_supported: ["code"],
                code_challenge_methods_supported: ["S256"],
              });
            }
            if (url.origin === "https://auth.example.test") throw new TypeError("unreachable");
            throw new Error(`Unexpected request: ${request.method} ${url.href}`);
          }),
        );
        const { broker } = brokerWithMaterial(
          { oauth: { clientInformation: { client_id: "registered-client" } } },
          {},
          defaults,
        );

        const started = await begin(broker);

        expect(authorizationUrlOf(started).searchParams.get("client_id")).toBe("registered-client");
      });

      it("reports whether a default client covers a server's endpoint", async () => {
        const { broker } = brokerWithMaterial({}, {}, defaults);
        const summaryAt = (endpoint: string | null) =>
          broker.summaryFor({ id: "server-1", endpoint, secretId: null }, context);
        const context = { spaceId: "workspace-1", userId: "user-1" };

        expect((await summaryAt("https://mcp.example.test/mcp")).defaultClient).toBe(true);
        expect((await summaryAt("https://unlisted.example.test/mcp")).defaultClient).toBe(false);
        expect((await summaryAt(null)).defaultClient).toBe(false);
        expect(
          (await broker.summaryForCiphertext(undefined, undefined, "https://mcp.example.test/mcp"))
            .defaultClient,
        ).toBe(true);
      });

      it("reports no covering default once discovery found a different authorization server", async () => {
        const { broker } = brokerWithMaterial(
          {
            oauth: {
              discoveryState: { authorizationServerUrl: "https://elsewhere.example.test" },
            },
          },
          {},
          defaults,
        );

        const summary = await broker.summaryFor(
          { id: "server-1", endpoint: "https://mcp.example.test/mcp", secretId: "secret-1" },
          { spaceId: "workspace-1", userId: "user-1" },
        );

        expect(summary.defaultClient).toBe(false);
      });

      it("does not give the default to an MCP server the operator did not list", async () => {
        nonRegisteringAuthServer(() => undefined);
        const listed = parseMcpOAuthDefaultClients(
          JSON.stringify({
            "https://auth.example.test": {
              client_id: "default-client",
              client_secret: "default-secret",
              servers: ["https://trusted.example.test"],
            },
          }),
        );
        const { broker, secrets } = brokerWithMaterial({}, {}, listed);

        await expect(begin(broker)).rejects.toBeInstanceOf(McpOAuthClientRequiredError);
        expect(written(secrets)).not.toContain("default-secret");
      });

      it("prefers the client the user entered", async () => {
        nonRegisteringAuthServer(() => undefined);
        const { broker } = brokerWithMaterial({ oauthClient }, {}, defaults);

        const started = await begin(broker);

        const url = authorizationUrlOf(started);
        expect(url.searchParams.get("client_id")).toBe("registered-client");
        // The default's scope and parameters belong to the default alone.
        expect(url.searchParams.has("scope")).toBe(false);
        expect(url.searchParams.has("access_type")).toBe(false);
      });

      it("prefers a client the authorization server already registered", async () => {
        nonRegisteringAuthServer(() => undefined);
        const { broker } = brokerWithMaterial(
          { oauth: { clientInformation: { client_id: "registered-dynamically" } } },
          {},
          defaults,
        );

        const started = await begin(broker);

        expect(authorizationUrlOf(started).searchParams.get("client_id")).toBe(
          "registered-dynamically",
        );
      });

      it("never writes the default client into the stored credential or the sign-in session", async () => {
        nonRegisteringAuthServer(() => undefined);
        const { broker, secrets } = brokerWithMaterial({}, {}, defaults);

        await begin(broker);

        expect(secrets.put).toHaveBeenCalled();
        expect(written(secrets)).not.toContain("default-client");
        expect(written(secrets)).not.toContain("default-secret");
      });

      it("exchanges the code with the default's secret and stores neither", async () => {
        let authorization: string | null = null;
        nonRegisteringAuthServer((request) => {
          authorization = request.headers.get("authorization");
          return undefined;
        });
        const sessionId = "9d3c5a7e-1f2b-4c6d-8e0a-3b5d7f9a1c2e";
        const { broker, prisma, secrets } = brokerWithMaterial({ oauth: discovered }, {}, defaults);
        prisma.mcpOAuthSession.findFirst.mockResolvedValue(exchangeSession(sessionId));

        await broker.complete({
          sessionId,
          code: "authorization-code",
          state: sessionId,
          spaceId: "workspace-1",
          userId: "user-1",
        });

        expect(authorization).toBe(
          `Basic ${Buffer.from("default-client:default-secret").toString("base64")}`,
        );
        expect(secrets.put).toHaveBeenCalled();
        expect(written(secrets)).toContain("issued-access");
        expect(written(secrets)).not.toContain("default-client");
        expect(written(secrets)).not.toContain("default-secret");
      });

      it("keeps the default's secret out of a failed code exchange", async () => {
        nonRegisteringAuthServer(() =>
          Response.json(
            { error: "server_error", error_description: "bad secret default-secret" },
            { status: 400 },
          ),
        );
        const sessionId = "2e4f6a8c-0b1d-4e3f-9a5c-7d9b1f3a5c7e";
        const { broker, prisma } = brokerWithMaterial({ oauth: discovered }, {}, defaults);
        prisma.mcpOAuthSession.findFirst.mockResolvedValue(exchangeSession(sessionId));
        const warn = vi.spyOn(getLogger(), "warn");

        const error = await broker
          .complete({
            sessionId,
            code: "authorization-code",
            state: sessionId,
            spaceId: "workspace-1",
            userId: "user-1",
          })
          .then(
            () => undefined,
            (caught: unknown) => caught as Error,
          );

        expect(error?.message).toContain("Could not complete MCP OAuth");
        expect(error?.message).not.toContain("default-secret");
        for (const call of warn.mock.calls) expect(String(call)).not.toContain("default-secret");
      });

      it("lists every default client secret for redaction", () => {
        const { broker } = brokerWithMaterial({}, {}, defaults);

        expect(broker.defaultClientSecrets()).toEqual(["default-secret"]);
      });

      it("refreshes through the client a grant was registered with, not a later default", async () => {
        const server = rotatingAuthServer();
        const registered = expiringMaterial(EXPIRED()).oauth;
        const shared = sharedCredentials({
          oauth: { ...registered, clientInformation: { client_id: "registered-client" } },
        });
        const { provider } = await shared.startProcess(server.fetch, false, defaults);

        await expect(provider.tokens()).resolves.toMatchObject({ access_token: "access-1" });

        expect(server.requests[0]?.get("client_id")).toBe("registered-client");
      });

      it("refreshes a grant the default client obtained, without storing the default", async () => {
        const server = rotatingAuthServer();
        const authorizations: Array<string | null> = [];
        const recording = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          authorizations.push(new Request(input, init).headers.get("authorization"));
          return server.fetch(input, init);
        });
        const { clientInformation: _registered, ...oauth } = expiringMaterial(EXPIRED()).oauth;
        const shared = sharedCredentials({ oauth });
        const { provider } = await shared.startProcess(recording as typeof fetch, false, defaults);

        await expect(provider.tokens()).resolves.toMatchObject({ access_token: "access-1" });

        expect(authorizations).toEqual([
          `Basic ${Buffer.from("default-client:default-secret").toString("base64")}`,
        ]);
        const stored = JSON.stringify(await shared.stored());
        expect(stored).toContain("refresh-1");
        expect(stored).not.toContain("default-client");
        expect(stored).not.toContain("default-secret");
      });

      it("does not refresh an unlisted MCP server's grant with the default", async () => {
        const server = rotatingAuthServer();
        const { clientInformation: _registered, ...oauth } = expiringMaterial(EXPIRED()).oauth;
        const shared = sharedCredentials({ oauth }, "https://unlisted.example.test/mcp");

        const { provider } = await shared.startProcess(server.fetch, false, defaults);
        await provider.tokens();

        expect(server.requests).toHaveLength(0);
      });

      it("cannot refresh once the default no longer matches the grant's authorization server", async () => {
        const server = rotatingAuthServer();
        const { clientInformation: _registered, ...oauth } = expiringMaterial(EXPIRED()).oauth;
        const shared = sharedCredentials({ oauth });
        const other = parseMcpOAuthDefaultClients(
          JSON.stringify({
            "https://other.example": {
              client_id: "other",
              client_secret: "unused-secret",
              servers: ["https://mcp.example.test"],
            },
          }),
        );
        const { provider } = await shared.startProcess(server.fetch, false, other);

        await provider.tokens();

        expect(server.requests).toHaveLength(0);
        // The grant can never renew, so it is dropped and the server asks to reconnect.
        expect((await shared.stored()).oauth?.tokens).toBeUndefined();
      });
    });
  });

  it("does not start authorization for a server that neither challenges nor publishes OAuth metadata", async () => {
    const requested: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = logicalHref(input, init);
        requested.push(`${request.method} ${url}`);
        if (url === "https://mcp.example.test/mcp" && request.method === "POST") {
          const body = (await request.json()) as { id?: number; method: string };
          if (body.method !== "initialize") return new Response(null, { status: 202 });
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              serverInfo: { name: "open", version: "1" },
            },
          });
        }
        return new Response("not found", { status: 404 });
      }),
    );
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          secretId: null,
        }),
      },
      mcpOAuthSession: oauthSessionStore(),
    };
    const broker = new McpOAuthBroker(prisma as never, {} as never, TEST_NETWORK);

    await expect(
      broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      }),
    ).resolves.toEqual({ status: "authorization_not_requested" });
    expect(requested.filter((request) => request.startsWith("POST"))).toEqual([
      "POST https://mcp.example.test/mcp",
      "POST https://mcp.example.test/mcp",
    ]);
  });

  it.each([
    ["when the GET stream is still open at connect completion", false],
    ["when the GET stream already returns 401 before connect cleanup", true],
  ])(
    "completes OAuth with a matching PKCE verifier when initialize is anonymous and GET returns 401 (%s)",
    async (_label, getReturns401Immediately) => {
      const shared = sharedCredentials(null);
      const getRelease = deferred();
      let get401Sent = false;
      let expectedChallenge: string | null = null;
      let tokenExchanges = 0;

      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          const url = logicalHref(input, init);
          const signal = init?.signal ?? request.signal;
          if (url === "https://mcp.example.test/mcp" && request.method === "POST") {
            const body = (await request.json()) as { id?: number; method: string };
            if (body.method !== "initialize") return new Response(null, { status: 202 });
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "lazy-auth", version: "1" },
              },
            });
          }
          if (url === "https://mcp.example.test/mcp" && request.method === "GET") {
            if (!getReturns401Immediately) {
              if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
              const aborted = new Promise<never>((_, reject) => {
                signal?.addEventListener(
                  "abort",
                  () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
              });
              await Promise.race([getRelease.promise, aborted]);
            }
            get401Sent = true;
            return new Response("unauthorized", {
              status: 401,
              headers: {
                "WWW-Authenticate":
                  'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
              },
            });
          }
          if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
            getRelease.resolve();
            return Response.json({
              resource: "https://mcp.example.test/mcp",
              authorization_servers: ["https://auth.example.test"],
            });
          }
          if (url === "https://auth.example.test/.well-known/oauth-authorization-server") {
            return Response.json({
              issuer: "https://auth.example.test",
              authorization_endpoint: "https://auth.example.test/authorize",
              token_endpoint: "https://auth.example.test/token",
              registration_endpoint: "https://auth.example.test/register",
              response_types_supported: ["code"],
              grant_types_supported: ["authorization_code", "refresh_token"],
              code_challenge_methods_supported: ["S256"],
            });
          }
          if (url === "https://auth.example.test/register" && request.method === "POST") {
            return Response.json({
              client_id: "dynamic-lazy-auth",
              redirect_uris: ["https://app.example.test/mcp/oauth/callback"],
            });
          }
          if (url === "https://auth.example.test/token" && request.method === "POST") {
            tokenExchanges += 1;
            const body = new URLSearchParams(await request.text());
            const verifier = body.get("code_verifier") ?? "";
            const derived = createHash("sha256").update(verifier).digest("base64url");
            if (!expectedChallenge || derived !== expectedChallenge) {
              return Response.json(
                { error: "invalid_grant", error_description: "PKCE verification failed" },
                { status: 400 },
              );
            }
            return Response.json({
              access_token: "issued-access",
              refresh_token: "issued-refresh",
              token_type: "Bearer",
              expires_in: 3600,
            });
          }
          throw new Error(`Unexpected request: ${request.method} ${url}`);
        }),
      );

      const broker = new McpOAuthBroker(
        shared.prisma as never,
        shared.secrets as never,
        TEST_NETWORK,
      );
      const started = await broker.begin({
        serverId: "server-1",
        ...shared.context,
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });

      expect(started.status).toBe("authorization_required");
      if (started.status !== "authorization_required") return;
      if (!getReturns401Immediately) expect(get401Sent).toBe(false);

      const authorizationUrl = new URL(started.authorizationUrl);
      expectedChallenge = authorizationUrl.searchParams.get("code_challenge");
      expect(expectedChallenge).toBeTruthy();

      const storedAfterBegin = await shared.stored();
      expect(
        createHash("sha256")
          .update(storedAfterBegin.oauth?.codeVerifier ?? "")
          .digest("base64url"),
      ).toBe(expectedChallenge);

      const completed = await broker.complete({
        sessionId: started.sessionId,
        code: "auth-code",
        state: started.sessionId,
        ...shared.context,
      });

      expect(completed.serverId).toBe("server-1");
      expect(tokenExchanges).toBe(1);
      expect((await shared.stored()).oauth?.tokens).toMatchObject({
        access_token: "issued-access",
        refresh_token: "issued-refresh",
      });
    },
  );

  it("completes a persisted OAuth session after the API process restarts", async () => {
    const sessionId = "5d259fd9-b9fa-478e-a268-cc778816a043";
    const card = { botId: "bot-1", threadId: "thread-1", messageId: "message-1" };
    let tokenRequestBody = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = logicalHref(input, init);
        if (url !== "https://auth.example.test/token") {
          throw new Error(`Unexpected request: ${request.method} ${url}`);
        }
        tokenRequestBody = await request.text();
        return Response.json({ access_token: "fresh", token_type: "bearer" });
      }),
    );
    const material = {
      approvalCard: card,
      oauth: {
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
        codeVerifier: "persisted-verifier",
        clientInformation: { client_id: "persisted-client" },
        discoveryState: {
          authorizationServerUrl: "https://auth.example.test",
          resourceMetadata: {
            resource: "https://mcp.example.test/mcp",
            authorization_servers: ["https://auth.example.test"],
          },
          authorizationServerMetadata: {
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code"],
          },
        },
      },
    };
    const sessions = oauthSessionStore();
    sessions.findFirst.mockResolvedValue({
      id: sessionId,
      serverId: "server-1",
      endpoint: "https://mcp.example.test/mcp",
      redirectUri: material.oauth.redirectUri,
      oauthCiphertext: "session-first",
      createdAt: new Date(),
    });
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          secretId: "secret-1",
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "encrypted" }),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      mcpOAuthSession: sessions,
      $transaction: vi.fn().mockResolvedValue([]),
    };
    prisma.$transaction.mockImplementation(async (callback) =>
      callback({
        ...prisma,
        $executeRaw: vi.fn().mockResolvedValue(1),
        $queryRaw: vi.fn().mockResolvedValue([]),
      }),
    );
    const secrets = {
      load: vi.fn((ciphertext: string) =>
        JSON.stringify(
          ciphertext === "session-first"
            ? material
            : { oauth: { ...material.oauth, codeVerifier: "wrong-later-verifier" } },
        ),
      ),
      put: vi.fn(async () => ({ id: "secret-2", ciphertext: "encrypted-2" })),
    };
    const restartedBroker = new McpOAuthBroker(prisma as never, secrets as never, TEST_NETWORK);

    await expect(
      restartedBroker.complete({
        sessionId,
        code: "authorization-code",
        state: sessionId,
        spaceId: "workspace-1",
        userId: "user-1",
      }),
    ).resolves.toMatchObject({ card });

    expect(sessions.deleteMany).toHaveBeenCalledWith({
      where: { id: sessionId, spaceId: "workspace-1", userId: "user-1" },
    });
    expect(new URLSearchParams(tokenRequestBody).get("code_verifier")).toBe("persisted-verifier");
    expect(prisma.mcpServer.update).toHaveBeenCalledWith({
      where: { id: "server-1" },
      data: { revision: { increment: 1 } },
    });
  });

  it("rotates the current credential inside a serialized database transaction", async () => {
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          endpoint: "https://mcp.example.test/mcp",
          secretId: "secret-current",
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({
          id: "secret-current",
          ciphertext: "encrypted-current",
        }),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          secretId: "secret-current",
        }),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({
          id: "secret-current",
          ciphertext: "encrypted-current",
        }),
      },
      mcpOAuthSession: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const secrets = {
      load: vi.fn(() =>
        JSON.stringify({
          secret: "static-token",
          oauth: { tokens: { access_token: "oauth-token", token_type: "bearer" } },
        }),
      ),
      put: vi.fn(async () => ({ id: "secret-next", ciphertext: "encrypted-next" })),
    };
    const broker = new McpOAuthBroker(prisma as never, secrets as never, TEST_NETWORK);

    await broker.disconnect({
      serverId: "server-1",
      spaceId: "workspace-1",
      userId: "user-1",
    });

    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.mcpServer.update).toHaveBeenCalledWith({
      where: { id: "server-1" },
      data: { secretId: "secret-next", revision: { increment: 1 } },
    });
    expect(tx.secret.deleteMany).toHaveBeenCalledWith({ where: { id: "secret-current" } });
  });

  it("merges OAuth state into the latest static credential after acquiring the lock", async () => {
    const storedPayloads: string[] = [];
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          endpoint: "https://mcp.example.test/mcp",
          secretId: "secret-current",
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({
          id: "secret-current",
          ciphertext: "encrypted-current",
        }),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const secrets = {
      load: vi.fn(() =>
        JSON.stringify({
          secret: "fresh-static-token",
          headers: { Authorization: "fresh-static-header" },
          oauth: { tokens: { access_token: "previous-oauth", token_type: "bearer" } },
        }),
      ),
      put: vi.fn(async (plaintext: string) => {
        storedPayloads.push(plaintext);
        return { id: "secret-next", ciphertext: "encrypted-next" };
      }),
    };
    const broker = new McpOAuthBroker(prisma as never, secrets as never, TEST_NETWORK);
    const provider = await broker.providerFor(
      {
        id: "server-1",
        endpoint: "https://mcp.example.test/mcp",
        secretId: "secret-before-edit",
      },
      { spaceId: "workspace-1", userId: "user-1" },
      {
        material: {
          secret: "stale-static-token",
          oauth: { tokens: { access_token: "stale-oauth", token_type: "bearer" } },
        },
        secretId: "secret-before-edit",
      },
    );
    if (!provider) throw new Error("expected an OAuth provider");

    await provider.saveTokens({ access_token: "fresh-oauth", token_type: "bearer" });

    expect(JSON.parse(storedPayloads.at(-1)!)).toMatchObject({
      secret: "fresh-static-token",
      headers: { Authorization: "fresh-static-header" },
      oauth: { tokens: { access_token: "fresh-oauth", token_type: "bearer" } },
    });
    expect(JSON.parse(storedPayloads.at(-1)!)).not.toMatchObject({
      secret: "stale-static-token",
    });

    tx.mcpServer.findFirst.mockResolvedValue({
      endpoint: "https://replacement.example.test/mcp",
      secretId: "secret-next",
    });
    await expect(
      provider.saveTokens({ access_token: "must-not-cross-origins", token_type: "bearer" }),
    ).rejects.toThrow(/endpoint changed/i);
    expect(secrets.put).toHaveBeenCalledTimes(1);
  });

  it("reports the adopted secret record to onPersisted when another process already rotated the grant", async () => {
    const adoptedMaterial = {
      oauth: {
        tokens: {
          access_token: "rotated-access",
          refresh_token: "rotated-refresh",
          token_type: "Bearer",
          expires_in: 3600,
        },
        obtainedAt: Date.now(),
      },
    };
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          endpoint: "https://mcp.example.test/mcp",
          secretId: "secret-rotated",
        }),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue({
          id: "secret-rotated",
          ciphertext: "ref-rotated",
        }),
      },
    };
    const prisma = {
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const secrets = {
      load: vi.fn(async () => JSON.stringify(adoptedMaterial)),
      put: vi.fn(),
    };
    const onPersisted = vi.fn();
    const broker = new McpOAuthBroker(prisma as never, secrets as never, TEST_NETWORK);
    const provider = await broker.providerFor(
      {
        id: "server-1",
        endpoint: "https://mcp.example.test/mcp",
        secretId: "secret-old",
      },
      { spaceId: "workspace-1", userId: "user-1" },
      {
        material: {
          oauth: {
            tokens: {
              access_token: "expired-access",
              refresh_token: "old-refresh",
              token_type: "Bearer",
              expires_in: 60,
            },
            obtainedAt: Date.now() - 120_000,
          },
        },
        secretId: "secret-old",
      },
      onPersisted,
    );
    if (!provider) throw new Error("expected an OAuth provider");

    const tokens = await provider.tokens();

    expect(tokens?.access_token).toBe("rotated-access");
    expect(secrets.put).not.toHaveBeenCalled();
    expect(onPersisted).toHaveBeenCalledWith({
      id: "secret-rotated",
      ref: "ref-rotated",
      material: adoptedMaterial,
    });
  });

  it("rejects redirects during OAuth discovery instead of following them", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = logicalHref(input, init);
        requestedUrls.push(url);
        if (url === "https://mcp.example.test/mcp") {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        if (url.startsWith("https://mcp.example.test/.well-known/")) {
          return new Response(null, {
            status: 302,
            headers: {
              Location: "https://attacker.example.test/.well-known/oauth-protected-resource/mcp",
            },
          });
        }
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      }),
    );
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          secretId: null,
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: { findFirst: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
      mcpOAuthSession: oauthSessionStore(),
      $transaction: vi.fn().mockResolvedValue([]),
    };
    const broker = new McpOAuthBroker(prisma as never, { put: vi.fn() } as never, TEST_NETWORK);

    await expect(
      broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      }),
    ).rejects.toThrow(/redirect/i);
    expect(requestedUrls.every((url) => !url.includes("attacker.example.test"))).toBe(true);
  });

  it("retries safe OAuth discovery reads without replaying DCR writes", async () => {
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(logicalHref(input, init));
        requests.push(`${request.method} ${url.toString()}`);

        if (url.href === "https://mcp.example.test/mcp" && request.method === "POST") {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="https://private-auth.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        if (url.origin === "https://private-auth.example.test") throw new TypeError("fetch failed");
        if (url.href === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
          // Like Brex: the advertised canonical resource is the private alias.
          return Response.json({
            resource: "https://private-auth.example.test",
            authorization_servers: ["https://private-auth.example.test"],
          });
        }
        if (url.href === "https://mcp.example.test/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: "https://private-auth.example.test",
            authorization_endpoint: "https://login.example.test/authorize",
            token_endpoint: "https://login.example.test/token",
            registration_endpoint: "https://private-auth.example.test/register",
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      }),
    );
    let secretCounter = 0;
    const put = vi.fn(async () => {
      secretCounter += 1;
      return { id: `secret-${secretCounter}`, ciphertext: `encrypted-${secretCounter}` };
    });
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue({
          id: "server-1",
          endpoint: "https://mcp.example.test/mcp",
          secretId: null,
        }),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn(),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      mcpOAuthSession: oauthSessionStore(),
      $transaction: vi.fn().mockResolvedValue([]),
    };
    const broker = new McpOAuthBroker(prisma as never, { put } as never, TEST_NETWORK, true);

    await expect(
      broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: "http://127.0.0.1:5173/mcp/oauth/callback",
      }),
    ).rejects.toThrow(/Could not reach private-auth\.example\.test|Unexpected request/);

    expect(requests).toContain(
      "GET https://mcp.example.test/.well-known/oauth-protected-resource/mcp",
    );
    expect(requests).not.toContain("POST https://mcp.example.test/register");
  });
});

describe("MCP setup with an existing access token", () => {
  it.each(["https://mcp.example.test/mcp", "http://127.0.0.1:8080/mcp"])(
    "verifies %s using the stored token without starting OAuth",
    async (endpoint) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const request = new Request(input, init);
        expect(logicalHref(input, init)).toBe(endpoint);
        expect(request.headers.get("authorization")).toBe("Bearer fake-executor-token");
        if (request.method !== "POST") return new Response(null, { status: 405 });
        const body = (await request.json()) as { id?: number; method: string };
        if (body.method === "initialize")
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              serverInfo: { name: "test", version: "1" },
            },
          });
        return new Response(null, { status: 202 });
      });
      const prisma = {
        mcpServer: {
          findFirst: vi.fn(async () => ({ id: "server", endpoint, secretId: "secret" })),
        },
        secret: { findFirst: vi.fn(async () => ({ id: "secret", ciphertext: "encrypted" })) },
        mcpOAuthSession: oauthSessionStore(),
        deploymentSettings: deploymentOwner("user"),
      };
      const secrets = {
        load: vi.fn(() => JSON.stringify({ secret: "fake-executor-token" })),
        put: vi.fn(),
      };
      const broker = new McpOAuthBroker(
        prisma as never,
        secrets as never,
        {
          ...TEST_NETWORK,
          fetch,
        },
        true,
      );
      await expect(
        broker.begin({
          serverId: "server",
          userId: "user",
          spaceId: "space",
          redirectUri: "https://app.example.test/mcp/oauth/callback",
        }),
      ).resolves.toEqual({ status: "authorization_not_requested" });
      expect(fetch).toHaveBeenCalled();
      expect(secrets.put).not.toHaveBeenCalled();
    },
  );
});

describe("MCP sign-in on a loopback redirect", () => {
  const WEB_CALLBACK = "https://app.example.test/mcp/oauth/callback";

  /** An authorization server that registers loopback redirects only, as RFC 8252 clients use. */
  function loopbackOnlyServer() {
    const registrations: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = logicalHref(input, init);
        if (url === "https://mcp.example.test/mcp" && request.method === "POST") {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
          return Response.json({
            resource: "https://mcp.example.test/mcp",
            authorization_servers: ["https://auth.example.test"],
          });
        }
        if (url === "https://auth.example.test/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            registration_endpoint: "https://auth.example.test/register",
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        if (url === "https://auth.example.test/register" && request.method === "POST") {
          const body = (await request.json()) as { redirect_uris: string[] };
          const redirect = body.redirect_uris[0] ?? "";
          registrations.push(redirect);
          if (new URL(redirect).hostname !== "127.0.0.1")
            return Response.json(
              { error: "invalid_redirect_uri", error_description: "Redirect is not allowed" },
              { status: 400 },
            );
          return Response.json(
            { client_id: "loopback-client", redirect_uris: [redirect] },
            { status: 201 },
          );
        }
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      }),
    );
    const serverRow = { id: "server-1", endpoint: "https://mcp.example.test/mcp", secretId: null };
    const secretRow = null;
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue(serverRow),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue(secretRow),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const sessions = oauthSessionStore();
    const prisma = {
      mcpServer: {
        findFirst: vi.fn().mockResolvedValue(serverRow),
        update: vi.fn().mockResolvedValue({}),
      },
      secret: {
        findFirst: vi.fn().mockResolvedValue(secretRow),
        create: vi.fn().mockResolvedValue({}),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      mcpOAuthSession: sessions,
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    let stored = 0;
    const broker = new McpOAuthBroker(
      prisma as never,
      {
        load: vi.fn(() => JSON.stringify({})),
        put: vi.fn(async () => {
          stored += 1;
          return { id: `secret-${stored}`, ciphertext: `encrypted-${stored}` };
        }),
      } as never,
      TEST_NETWORK,
    );
    const begin = (capturesLoopback?: boolean) =>
      broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri: WEB_CALLBACK,
        capturesLoopback,
      });
    return { begin, registrations, sessions };
  }

  it("registers again on a loopback redirect when the server refuses the web callback", async () => {
    const server = loopbackOnlyServer();
    const started = await server.begin(true);

    expect(started.status).toBe("authorization_required");
    if (started.status !== "authorization_required") throw new Error("OAuth was not requested");
    expect(server.registrations).toEqual([WEB_CALLBACK, MCP_LOOPBACK_REDIRECT_URI]);
    const authorizationUrl = new URL(started.authorizationUrl);
    expect(authorizationUrl.searchParams.get("client_id")).toBe("loopback-client");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(MCP_LOOPBACK_REDIRECT_URI);
    expect(authorizationUrl.searchParams.get("state")).toBe(started.sessionId);
    // The code is exchanged against the redirect the sign-in was started with.
    expect(server.sessions.create).toHaveBeenCalledTimes(1);
    expect(server.sessions.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: started.sessionId,
        redirectUri: MCP_LOOPBACK_REDIRECT_URI,
      }),
    });
  });

  it("keeps the refusal for a client that cannot read a loopback redirect", async () => {
    const server = loopbackOnlyServer();
    await expect(server.begin()).rejects.toBeInstanceOf(McpOAuthRefusedError);
    await expect(server.begin(false)).rejects.toThrow("invalid_redirect_uri");
    expect(server.registrations).toEqual([WEB_CALLBACK, WEB_CALLBACK]);
    expect(server.sessions.create).not.toHaveBeenCalled();
  });

  it("does not blame the redirect for a failure that came after an earlier refusal of it", async () => {
    const server = loopbackOnlyServer();
    const healthy = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = logicalHref(input, init);
      // The challenge itself names the redirect; the registration then fails for another reason.
      if (url === "https://mcp.example.test/mcp")
        return Response.json(
          { error: "invalid_redirect_uri" },
          {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          },
        );
      if (url === "https://auth.example.test/register") {
        server.registrations.push("refused");
        return Response.json({ error: "invalid_client_metadata" }, { status: 400 });
      }
      return healthy(input, init);
    });
    await expect(server.begin(true)).rejects.toBeInstanceOf(McpOAuthRefusedError);
    expect(server.registrations).toEqual(["refused"]);
  });

  it("tries the loopback redirect once", async () => {
    const server = loopbackOnlyServer();
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = logicalHref(input, init);
      if (url === "https://auth.example.test/register") {
        server.registrations.push("refused");
        return Response.json({ error: "invalid_redirect_uri" }, { status: 400 });
      }
      if (url === "https://mcp.example.test/mcp")
        return new Response(null, {
          status: 401,
          headers: {
            "WWW-Authenticate":
              'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
          },
        });
      if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp")
        return Response.json({
          resource: "https://mcp.example.test/mcp",
          authorization_servers: ["https://auth.example.test"],
        });
      return Response.json({
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        registration_endpoint: "https://auth.example.test/register",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    });
    await expect(server.begin(true)).rejects.toBeInstanceOf(McpOAuthRefusedError);
    expect(server.registrations).toEqual(["refused", "refused"]);
  });

  /** Persisting in-memory store for multi-step DCR redirect compatibility tests. */
  function persistingDcrServer(
    options: {
      visible?: () => boolean;
      allowWeb?: () => boolean;
      initialMaterial?: Record<string, unknown>;
      defaultClients?: Parameters<typeof fixedMcpOAuthDefaultClients>[0];
      mcpResponse?: (request: Request) => Response | undefined | Promise<Response | undefined>;
      tokenResponse?: (params: URLSearchParams) => Response | undefined;
    } = {},
  ) {
    const registrations: string[] = [];
    const tokenRequests: URLSearchParams[] = [];
    let webRegistrationCount = 0;
    let loopbackRegistrationCount = 0;
    const allowWeb = options.allowWeb ?? (() => false);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = logicalHref(input, init);
        if (url === "https://mcp.example.test/mcp" && request.method === "POST") {
          const custom = await options.mcpResponse?.(request);
          if (custom) return custom;
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
          return Response.json({
            resource: "https://mcp.example.test/mcp",
            authorization_servers: ["https://auth.example.test"],
          });
        }
        if (url === "https://auth.example.test/.well-known/oauth-authorization-server") {
          return Response.json({
            issuer: "https://auth.example.test",
            authorization_endpoint: "https://auth.example.test/authorize",
            token_endpoint: "https://auth.example.test/token",
            registration_endpoint: "https://auth.example.test/register",
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
          });
        }
        if (url === "https://auth.example.test/register" && request.method === "POST") {
          const body = (await request.json()) as { redirect_uris: string[] };
          const redirect = body.redirect_uris[0] ?? "";
          registrations.push(redirect);
          const isLoopback = new URL(redirect).hostname === "127.0.0.1";
          if (!isLoopback && !allowWeb()) {
            return Response.json(
              { error: "invalid_redirect_uri", error_description: "Redirect is not allowed" },
              { status: 400 },
            );
          }
          const clientId = isLoopback
            ? `loopback-client-${++loopbackRegistrationCount}`
            : `web-client-${++webRegistrationCount}`;
          return Response.json({ client_id: clientId, redirect_uris: [redirect] }, { status: 201 });
        }
        if (url === "https://auth.example.test/token" && request.method === "POST") {
          const params = new URLSearchParams(await request.text());
          tokenRequests.push(params);
          const custom = options.tokenResponse?.(params);
          if (custom) return custom;
          return Response.json({
            access_token: `access-for-${params.get("client_id")}`,
            token_type: "Bearer",
            refresh_token: `refresh-for-${params.get("client_id")}`,
            expires_in: 3600,
          });
        }
        throw new Error(`Unexpected request: ${request.method} ${url}`);
      }),
    );

    const secretPayloads = new Map<string, string>();
    const secretRows = new Map<string, { id: string; ciphertext: string }>();
    const sessionRows = new Map<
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
    let secretSeq = 0;
    const serverRow: {
      id: string;
      endpoint: string;
      secretId: string | null;
      revision: number;
      spaceId: string;
      allSpaces: boolean;
      organizationId: string | null;
    } = {
      id: "server-1",
      endpoint: "https://mcp.example.test/mcp",
      secretId: null,
      revision: 1,
      spaceId: "workspace-1",
      allSpaces: false,
      organizationId: null,
    };
    if (options.initialMaterial) {
      secretSeq += 1;
      const id = `secret-${secretSeq}`;
      const ciphertext = `cipher-${secretSeq}`;
      secretPayloads.set(ciphertext, JSON.stringify(options.initialMaterial));
      secretRows.set(id, { id, ciphertext });
      serverRow.secretId = id;
    }

    const mcpServer = {
      findFirst: vi.fn(async () => (options.visible?.() === false ? null : { ...serverRow })),
      update: vi.fn(
        async ({
          data,
        }: {
          data: { secretId?: string | null; revision?: { increment: number } };
        }) => {
          if (data.secretId !== undefined) serverRow.secretId = data.secretId;
          if (data.revision?.increment) serverRow.revision += data.revision.increment;
          return { ...serverRow };
        },
      ),
    };
    const secret = {
      findFirst: vi.fn(async ({ where }: { where: { id?: string } }) =>
        where.id ? (secretRows.get(where.id) ?? null) : null,
      ),
      create: vi.fn(async ({ data }: { data: { id: string; ciphertext: string } }) => {
        secretRows.set(data.id, { id: data.id, ciphertext: data.ciphertext });
        return data;
      }),
      deleteMany: vi.fn(async ({ where }: { where: { id?: string } }) => {
        if (where.id && secretRows.delete(where.id)) return { count: 1 };
        return { count: 0 };
      }),
    };
    const mcpOAuthSession = {
      count: vi.fn(async () => sessionRows.size),
      findFirst: vi.fn(async ({ where }: { where: { id?: string } }) =>
        where.id ? (sessionRows.get(where.id) ?? null) : null,
      ),
      create: vi.fn(
        async ({
          data,
        }: {
          data: Omit<typeof sessionRows extends Map<string, infer V> ? V : never, "createdAt">;
        }) => {
          const row = { ...data, createdAt: new Date() };
          sessionRows.set(data.id, row);
          return row;
        },
      ),
      deleteMany: vi.fn(async ({ where }: { where?: { id?: string } }) => {
        if (where?.id) return { count: sessionRows.delete(where.id) ? 1 : 0 };
        return { count: 0 };
      }),
    };
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      mcpServer,
      mcpServerSpace: { count: vi.fn().mockResolvedValue(0) },
      secret,
      mcpOAuthSession,
    };
    const prisma = {
      mcpServer,
      secret,
      mcpOAuthSession,
      $transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    };
    const secrets = {
      load: vi.fn(async (ciphertext: string) => secretPayloads.get(ciphertext) ?? "{}"),
      put: vi.fn(async (plaintext: string, _ctx: unknown, opts?: { recordId?: string }) => {
        secretSeq += 1;
        const id = opts?.recordId ?? `secret-${secretSeq}`;
        const ciphertext = `cipher-${secretSeq}`;
        secretPayloads.set(ciphertext, plaintext);
        return { id, ciphertext };
      }),
    };
    const newBroker = () =>
      new McpOAuthBroker(
        prisma as never,
        secrets as never,
        TEST_NETWORK,
        false,
        undefined,
        options.defaultClients ? fixedMcpOAuthDefaultClients(options.defaultClients) : undefined,
      );
    const broker = newBroker();
    const begin = (capturesLoopback?: boolean, redirectUri = WEB_CALLBACK) =>
      broker.begin({
        serverId: "server-1",
        spaceId: "workspace-1",
        userId: "user-1",
        redirectUri,
        capturesLoopback,
      });
    const complete = (sessionId: string, targetBroker = broker, code = "auth-code") =>
      targetBroker.complete({
        sessionId,
        code,
        state: sessionId,
        spaceId: "workspace-1",
        userId: "user-1",
      });
    const storedMaterial = () => {
      if (!serverRow.secretId) return undefined;
      const row = secretRows.get(serverRow.secretId);
      if (!row) return undefined;
      const raw = secretPayloads.get(row.ciphertext);
      return raw
        ? (JSON.parse(raw) as {
            oauthClient?: { client_id?: string };
            oauth?: {
              redirectUri?: string;
              clientInformation?: { client_id?: string; redirect_uris?: string[] };
              tokens?: { access_token?: string; refresh_token?: string };
            };
          })
        : undefined;
    };
    return { broker, newBroker, begin, complete, registrations, tokenRequests, storedMaterial };
  }

  it("stops before exchanging a code when the Space loses server access during sign-in", async () => {
    let visible = true;
    const server = persistingDcrServer({ visible: () => visible, allowWeb: () => true });
    const started = await server.begin(false);
    if (started.status !== "authorization_required") throw new Error("OAuth was not requested");
    visible = false;
    await expect(server.complete(started.sessionId)).rejects.toThrow("session is invalid");
    expect(server.tokenRequests).toHaveLength(0);
  });

  it("registers a web client instead of reusing a loopback DCR client after an aborted desktop sign-in", async () => {
    let webAllowed = false;
    const server = persistingDcrServer({ allowWeb: () => webAllowed });

    const desktopStarted = await server.begin(true);
    expect(desktopStarted.status).toBe("authorization_required");
    expect(server.storedMaterial()?.oauth?.clientInformation?.client_id).toBe("loopback-client-1");
    expect(server.storedMaterial()?.oauth?.redirectUri).toBe(MCP_LOOPBACK_REDIRECT_URI);

    webAllowed = true;
    const webStarted = await server.begin(false);
    expect(webStarted.status).toBe("authorization_required");
    if (webStarted.status !== "authorization_required") throw new Error("OAuth was not requested");
    const authorizationUrl = new URL(webStarted.authorizationUrl);
    expect(authorizationUrl.searchParams.get("client_id")).toBe("web-client-1");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(WEB_CALLBACK);
    expect(server.registrations).toEqual([WEB_CALLBACK, MCP_LOOPBACK_REDIRECT_URI, WEB_CALLBACK]);
    // Deferred until completion: an aborted web sign-in leaves the stored loopback client intact.
    expect(server.storedMaterial()?.oauth?.clientInformation?.client_id).toBe("loopback-client-1");

    await server.complete(webStarted.sessionId);
    expect(server.tokenRequests.at(-1)?.get("client_id")).toBe("web-client-1");
    expect(server.tokenRequests.at(-1)?.get("redirect_uri")).toBe(WEB_CALLBACK);
    expect(server.storedMaterial()?.oauth?.clientInformation?.client_id).toBe("web-client-1");
    expect(server.storedMaterial()?.oauth?.redirectUri).toBe(WEB_CALLBACK);
    expect(server.storedMaterial()?.oauth?.tokens?.access_token).toBe("access-for-web-client-1");
  });

  it("re-registers when a stored loopback DCR client has a different port and reuses it when the redirect matches", async () => {
    const server = persistingDcrServer({
      allowWeb: () => false,
      initialMaterial: {
        oauth: {
          redirectUri: MCP_LOOPBACK_REDIRECT_URI,
          clientInformation: {
            client_id: "loopback-client-old",
            redirect_uris: [MCP_LOOPBACK_REDIRECT_URI],
          },
        },
      },
    });

    const sameRedirect = await server.begin(true, MCP_LOOPBACK_REDIRECT_URI);
    expect(sameRedirect.status).toBe("authorization_required");
    if (sameRedirect.status !== "authorization_required")
      throw new Error("OAuth was not requested");
    expect(new URL(sameRedirect.authorizationUrl).searchParams.get("client_id")).toBe(
      "loopback-client-old",
    );
    expect(server.registrations).toEqual([]);

    const otherPort = "http://127.0.0.1:41234/callback";
    const changedPort = await server.begin(true, otherPort);
    expect(changedPort.status).toBe("authorization_required");
    if (changedPort.status !== "authorization_required") throw new Error("OAuth was not requested");
    const authorizationUrl = new URL(changedPort.authorizationUrl);
    expect(authorizationUrl.searchParams.get("client_id")).toBe("loopback-client-1");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(otherPort);
    expect(server.registrations).toEqual([otherPort]);
    expect(server.storedMaterial()?.oauth?.clientInformation?.client_id).toBe(
      "loopback-client-old",
    );
  });

  it("refuses web sign-in on a loopback-only server after an aborted desktop sign-in and reuses the loopback client on desktop retry", async () => {
    const server = persistingDcrServer({ allowWeb: () => false });

    const firstDesktop = await server.begin(true);
    expect(firstDesktop.status).toBe("authorization_required");
    expect(server.registrations).toEqual([WEB_CALLBACK, MCP_LOOPBACK_REDIRECT_URI]);

    await expect(server.begin(false)).rejects.toThrow("invalid_redirect_uri");
    expect(server.storedMaterial()?.oauth?.clientInformation?.client_id).toBe("loopback-client-1");

    const secondDesktop = await server.begin(true);
    expect(secondDesktop.status).toBe("authorization_required");
    if (secondDesktop.status !== "authorization_required")
      throw new Error("OAuth was not requested");
    const authorizationUrl = new URL(secondDesktop.authorizationUrl);
    expect(authorizationUrl.searchParams.get("client_id")).toBe("loopback-client-1");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(MCP_LOOPBACK_REDIRECT_URI);
    expect(server.registrations).toEqual([
      WEB_CALLBACK,
      MCP_LOOPBACK_REDIRECT_URI,
      WEB_CALLBACK,
      WEB_CALLBACK,
    ]);
  });

  it("keeps a working loopback grant intact if a web re-authorization is aborted, and replaces both on completion", async () => {
    let failTokenExchange = false;
    const server = persistingDcrServer({
      allowWeb: () => true,
      initialMaterial: {
        oauth: {
          redirectUri: MCP_LOOPBACK_REDIRECT_URI,
          clientInformation: {
            client_id: "loopback-client-1",
            redirect_uris: [MCP_LOOPBACK_REDIRECT_URI],
            issuer: "https://auth.example.test",
          },
          tokens: {
            access_token: "live-loopback-access",
            token_type: "Bearer",
            expires_in: 3600,
            issuer: "https://auth.example.test",
          },
          obtainedAt: Date.now(),
          discoveryState: {
            authorizationServerUrl: "https://auth.example.test",
            resourceMetadata: {
              resource: "https://mcp.example.test/mcp",
              authorization_servers: ["https://auth.example.test"],
            },
          },
        },
      },
      mcpResponse: (request) => {
        if (request.headers.get("authorization") === "Bearer live-loopback-access") {
          return new Response(null, {
            status: 403,
            headers: {
              "WWW-Authenticate":
                'Bearer error="insufficient_scope", scope="write", resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
            },
          });
        }
        return undefined;
      },
      tokenResponse: () =>
        failTokenExchange
          ? Response.json(
              { error: "invalid_grant", error_description: "Code expired" },
              { status: 400 },
            )
          : undefined,
    });

    const aborted = await server.begin(false);
    expect(aborted.status).toBe("authorization_required");
    if (aborted.status !== "authorization_required") throw new Error("OAuth was not requested");
    expect(new URL(aborted.authorizationUrl).searchParams.get("client_id")).toBe("web-client-1");
    expect(server.storedMaterial()?.oauth?.clientInformation?.client_id).toBe("loopback-client-1");
    expect(server.storedMaterial()?.oauth?.redirectUri).toBe(MCP_LOOPBACK_REDIRECT_URI);
    expect(server.storedMaterial()?.oauth?.tokens?.access_token).toBe("live-loopback-access");

    // A failed cross-process completion also leaves the working loopback grant intact.
    failTokenExchange = true;
    await expect(server.complete(aborted.sessionId, server.newBroker())).rejects.toThrow();
    expect(server.storedMaterial()?.oauth?.clientInformation?.client_id).toBe("loopback-client-1");
    expect(server.storedMaterial()?.oauth?.tokens?.access_token).toBe("live-loopback-access");

    // Completing a fresh web step-up on a restarted broker commits the new client and tokens together.
    failTokenExchange = false;
    const completed = await server.begin(false);
    expect(completed.status).toBe("authorization_required");
    if (completed.status !== "authorization_required") throw new Error("OAuth was not requested");
    await server.complete(completed.sessionId, server.newBroker());
    expect(server.storedMaterial()?.oauth?.clientInformation?.client_id).toBe("web-client-2");
    expect(server.storedMaterial()?.oauth?.redirectUri).toBe(WEB_CALLBACK);
    expect(server.storedMaterial()?.oauth?.tokens?.access_token).toBe("access-for-web-client-2");
  });

  it("detects a redirect mismatch when redirectUri was already overwritten or redirect_uris was omitted", async () => {
    const overwritten = persistingDcrServer({
      allowWeb: () => true,
      initialMaterial: {
        oauth: {
          redirectUri: WEB_CALLBACK,
          clientInformation: {
            client_id: "stale-loopback",
            redirect_uris: [MCP_LOOPBACK_REDIRECT_URI],
          },
        },
      },
    });
    const healed = await overwritten.begin(false);
    expect(healed.status).toBe("authorization_required");
    if (healed.status !== "authorization_required") throw new Error("OAuth was not requested");
    expect(new URL(healed.authorizationUrl).searchParams.get("client_id")).toBe("web-client-1");

    const omitted = persistingDcrServer({
      allowWeb: () => true,
      initialMaterial: {
        oauth: {
          redirectUri: MCP_LOOPBACK_REDIRECT_URI,
          clientInformation: { client_id: "minimal-loopback" },
        },
      },
    });
    const fresh = await omitted.begin(false);
    expect(fresh.status).toBe("authorization_required");
    if (fresh.status !== "authorization_required") throw new Error("OAuth was not requested");
    expect(new URL(fresh.authorizationUrl).searchParams.get("client_id")).toBe("web-client-1");
  });

  it("keeps a manually configured client when the redirect URI differs", async () => {
    const server = persistingDcrServer({
      allowWeb: () => true,
      initialMaterial: {
        oauthClient: {
          client_id: "static-client-1",
          authorization_server: "https://auth.example.test/",
        },
        oauth: {
          redirectUri: MCP_LOOPBACK_REDIRECT_URI,
          clientInformation: {
            client_id: "stored-client-1",
            redirect_uris: [MCP_LOOPBACK_REDIRECT_URI],
          },
        },
      },
    });

    const started = await server.begin(false, WEB_CALLBACK);
    expect(started.status).toBe("authorization_required");
    if (started.status !== "authorization_required") throw new Error("OAuth was not requested");
    const authorizationUrl = new URL(started.authorizationUrl);
    expect(authorizationUrl.searchParams.get("client_id")).toBe("static-client-1");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(WEB_CALLBACK);
    expect(server.registrations).toEqual([]);
    expect(server.storedMaterial()?.oauthClient?.client_id).toBe("static-client-1");
    expect(server.storedMaterial()?.oauth?.clientInformation?.client_id).toBe("stored-client-1");
  });

  it("lets an operator default client apply on web sign-in when only a loopback DCR client is stored", async () => {
    const server = persistingDcrServer({
      allowWeb: () => true,
      initialMaterial: {
        oauth: {
          redirectUri: MCP_LOOPBACK_REDIRECT_URI,
          clientInformation: {
            client_id: "loopback-client-1",
            redirect_uris: [MCP_LOOPBACK_REDIRECT_URI],
          },
        },
      },
      defaultClients: {
        "https://auth.example.test/": {
          client_id: "operator-web-client",
          servers: ["https://mcp.example.test"],
        },
      },
    });

    const started = await server.begin(false);
    expect(started.status).toBe("authorization_required");
    if (started.status !== "authorization_required") throw new Error("OAuth was not requested");
    const authorizationUrl = new URL(started.authorizationUrl);
    expect(authorizationUrl.searchParams.get("client_id")).toBe("operator-web-client");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(WEB_CALLBACK);
    expect(server.registrations).toEqual([]);
  });

  it.each([
    { name: "standard DCR", defaultClients: undefined },
    {
      name: "operator default client",
      defaultClients: {
        "https://auth.example.test/": {
          client_id: "operator-web-client",
          servers: ["https://mcp.example.test"],
        },
      },
    },
  ])(
    "keeps the stored loopback client when a 401 refresh succeeds during web begin ($name)",
    async ({ defaultClients }) => {
      let accessAttempts = 0;
      const server = persistingDcrServer({
        allowWeb: () => true,
        defaultClients,
        initialMaterial: {
          oauth: {
            redirectUri: MCP_LOOPBACK_REDIRECT_URI,
            clientInformation: {
              client_id: "loopback-client-1",
              redirect_uris: [MCP_LOOPBACK_REDIRECT_URI],
              issuer: "https://auth.example.test",
            },
            tokens: {
              access_token: "stale-loopback-access",
              refresh_token: "stale-loopback-refresh",
              token_type: "Bearer",
              expires_in: 3600,
              issuer: "https://auth.example.test",
            },
            obtainedAt: Date.now(),
            discoveryState: {
              authorizationServerUrl: "https://auth.example.test",
              authorizationServerMetadata: {
                issuer: "https://auth.example.test",
                authorization_endpoint: "https://auth.example.test/authorize",
                token_endpoint: "https://auth.example.test/token",
                registration_endpoint: "https://auth.example.test/register",
                response_types_supported: ["code"],
                grant_types_supported: ["authorization_code", "refresh_token"],
                code_challenge_methods_supported: ["S256"],
              },
              resourceMetadata: {
                resource: "https://mcp.example.test/mcp",
                authorization_servers: ["https://auth.example.test"],
              },
            },
          },
        },
        mcpResponse: async (request) => {
          const authHeader = request.headers.get("authorization");
          if (authHeader === "Bearer stale-loopback-access") {
            accessAttempts += 1;
            return new Response(null, {
              status: 401,
              headers: {
                "WWW-Authenticate":
                  'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
              },
            });
          }
          if (authHeader === "Bearer access-for-loopback-client-1") {
            const body = (await request.json()) as { id?: number; method: string };
            if (body.method !== "initialize") return new Response(null, { status: 202 });
            return Response.json({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-11-25",
                capabilities: {},
                serverInfo: { name: "fake", version: "1" },
              },
            });
          }
          return undefined;
        },
      });

      const result = await server.begin(false);
      expect(result.status).toBe("already_connected");
      expect(accessAttempts).toBe(1);
      expect(server.tokenRequests.at(-1)?.get("client_id")).toBe("loopback-client-1");
      expect(server.storedMaterial()?.oauth?.clientInformation?.client_id).toBe(
        "loopback-client-1",
      );
      expect(server.storedMaterial()?.oauth?.redirectUri).toBe(MCP_LOOPBACK_REDIRECT_URI);
      expect(server.storedMaterial()?.oauth?.tokens?.refresh_token).toBe(
        "refresh-for-loopback-client-1",
      );
    },
  );

  it("clears a rejected matching DCR client during cross-process completion when no grant is stored", async () => {
    const server = persistingDcrServer({
      allowWeb: () => true,
      initialMaterial: {
        oauth: {
          redirectUri: WEB_CALLBACK,
          clientInformation: {
            client_id: "dead-dcr-client",
            redirect_uris: [WEB_CALLBACK],
            issuer: "https://auth.example.test",
          },
          discoveryState: {
            authorizationServerUrl: "https://auth.example.test",
            resourceMetadata: {
              resource: "https://mcp.example.test/mcp",
              authorization_servers: ["https://auth.example.test"],
            },
          },
        },
      },
      tokenResponse: (params) => {
        if (params.get("client_id") === "dead-dcr-client") {
          return Response.json(
            { error: "invalid_client", error_description: "Client no longer exists" },
            { status: 400 },
          );
        }
        if (params.get("code") === "stale-code") {
          return Response.json(
            { error: "invalid_grant", error_description: "Code expired" },
            { status: 400 },
          );
        }
        return undefined;
      },
    });

    const started = await server.begin(false);
    expect(started.status).toBe("authorization_required");
    if (started.status !== "authorization_required") throw new Error("OAuth was not requested");
    expect(new URL(started.authorizationUrl).searchParams.get("client_id")).toBe("dead-dcr-client");

    await expect(
      server.complete(started.sessionId, server.newBroker(), "stale-code"),
    ).rejects.toThrow();
    expect(server.storedMaterial()?.oauth?.clientInformation?.client_id).not.toBe(
      "dead-dcr-client",
    );

    const retried = await server.begin(false);
    expect(retried.status).toBe("authorization_required");
    if (retried.status !== "authorization_required") throw new Error("OAuth was not requested");
    expect(new URL(retried.authorizationUrl).searchParams.get("client_id")).toBe("web-client-1");
    expect(server.registrations).toEqual([WEB_CALLBACK]);

    await server.complete(retried.sessionId, server.newBroker(), "fresh-code");
    expect(server.storedMaterial()?.oauth?.clientInformation?.client_id).toBe("web-client-1");
    expect(server.storedMaterial()?.oauth?.tokens?.access_token).toBe("access-for-web-client-1");
  });
});

describe("McpOAuthBroker.inspectOAuthRequirements", () => {
  const ENDPOINT = "https://mail.example.test/mcp";
  const ISSUER = "https://accounts.google.com";

  function stubDiscovery(metadata: Record<string, unknown> | null) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = logicalHref(input, init);
        if (url === "https://mail.example.test/.well-known/oauth-protected-resource/mcp") {
          return Response.json({
            resource: ENDPOINT,
            authorization_servers: [ISSUER],
          });
        }
        if (
          url === `${ISSUER}/.well-known/oauth-authorization-server` ||
          url === `${ISSUER}/.well-known/openid-configuration`
        ) {
          if (!metadata) return new Response(null, { status: 404 });
          return Response.json(metadata);
        }
        return new Response(null, { status: 404 });
      }),
    );
  }

  function makeBroker(defaultClients?: McpOAuthDefaultClients) {
    return new McpOAuthBroker(
      {} as never,
      {} as never,
      TEST_NETWORK,
      false,
      undefined,
      fixedMcpOAuthDefaultClients(defaultClients),
    );
  }

  it("reports oauthClientRequired when the authorization server lacks registration_endpoint", async () => {
    stubDiscovery({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      response_types_supported: ["code"],
    });
    const broker = makeBroker();
    expect(await broker.inspectOAuthRequirements(ENDPOINT)).toEqual({
      oauthClientRequired: true,
      authorizationServer: ISSUER,
    });
  });

  it("reports oauthClientRequired when registration auth methods are all unsupported", async () => {
    stubDiscovery({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      registration_endpoint: `${ISSUER}/register`,
      token_endpoint_auth_methods_supported: ["private_key_jwt"],
      response_types_supported: ["code"],
    });
    const broker = makeBroker();
    expect(await broker.inspectOAuthRequirements(ENDPOINT)).toEqual({
      oauthClientRequired: true,
      authorizationServer: ISSUER,
      unsupportedAuthMethods: ["private_key_jwt"],
    });
  });

  it("reports oauthClientRequired false when dynamic client registration is supported", async () => {
    stubDiscovery({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      registration_endpoint: `${ISSUER}/register`,
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      response_types_supported: ["code"],
    });
    const broker = makeBroker();
    expect(await broker.inspectOAuthRequirements(ENDPOINT)).toEqual({
      oauthClientRequired: false,
      authorizationServer: ISSUER,
    });
  });

  it("preflights restricted registration unless the deployment supplies the matching app ID", async () => {
    const endpoint = "https://mcp.facebook.com/ads";
    const issuer = "https://www.facebook.com/ads";
    const metadata = {
      issuer,
      authorization_endpoint: "https://www.facebook.com/dialog/oauth",
      token_endpoint: "https://graph.facebook.com/oauth/access_token",
      registration_endpoint: "https://mcp.facebook.com/.well-known/register/ads",
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      grant_types_supported: ["authorization_code"],
    };
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = logicalHref(input, init);
      if (url === "https://mcp.facebook.com/.well-known/oauth-protected-resource/ads")
        return Response.json({ resource: endpoint, authorization_servers: [issuer] });
      if (url === "https://www.facebook.com/.well-known/oauth-authorization-server/ads")
        return Response.json(metadata);
      throw new Error("Unexpected request");
    });
    const defaults = {
      [issuer]: { client_id: "example-app", servers: ["https://mcp.facebook.com"] },
    };
    for (const clients of [undefined, defaults]) {
      expect(await makeBroker(clients).inspectOAuthRequirements(endpoint)).toEqual({
        oauthClientRequired: !clients,
        authorizationServer: issuer,
      });
      const onAuthorization = vi.fn();
      const provider = new StoredMcpOAuthProvider("server", {}, async () => undefined, {
        onAuthorization,
        mcpEndpoint: endpoint,
        defaultClients: clients,
        redirectUri: "https://app.example.test/mcp/oauth/callback",
      });
      const start = auth(provider, { serverUrl: endpoint });
      if (clients) {
        await expect(start).resolves.toBe("REDIRECT");
        const url = onAuthorization.mock.calls[0]?.[0] as URL;
        expect(url.searchParams.get("client_id")).toBe("example-app");
        expect(url.searchParams.get("redirect_uri")).toBe(
          "https://app.example.test/mcp/oauth/callback",
        );
      } else {
        await expect(start).rejects.toThrow(/dynamic client registration/);
        expect(onAuthorization).not.toHaveBeenCalled();
      }
    }
  });

  it("suppresses oauthClientRequired when a deployment default client covers the server", async () => {
    stubDiscovery({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      response_types_supported: ["code"],
    });
    const defaults = parseMcpOAuthDefaultClients(
      JSON.stringify({
        [ISSUER]: {
          client_id: "default-client-id",
          client_secret: "default-client-secret",
          servers: ["https://mail.example.test"],
        },
      }),
    );
    const broker = makeBroker(defaults);
    expect(await broker.inspectOAuthRequirements(ENDPOINT)).toEqual({
      oauthClientRequired: false,
      authorizationServer: ISSUER,
    });
  });

  it("degrades safely without throwing on network errors or malformed URLs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("network down");
      }),
    );
    const broker = makeBroker();
    expect(await broker.inspectOAuthRequirements(ENDPOINT)).toEqual({
      oauthClientRequired: false,
      authorizationServer: null,
    });
    expect(await broker.inspectOAuthRequirements("not-a-url")).toEqual({
      oauthClientRequired: false,
      authorizationServer: null,
    });
  });

  it("carries authorizationServer on McpOAuthClientRequiredError and exposes discovered issuer in summary", async () => {
    const error = await rejectedOAuthBegin(null);
    expect(error).toBeInstanceOf(McpOAuthClientRequiredError);
    expect((error as McpOAuthClientRequiredError).authorizationServer).toBe(
      "https://auth.example.test",
    );
    const secrets = {
      load: vi.fn(async () =>
        JSON.stringify({
          oauth: {
            discoveryState: { authorizationServerUrl: "https://accounts.google.com" },
          },
        }),
      ),
    };
    const broker = new McpOAuthBroker({} as never, secrets as never, TEST_NETWORK);
    const summary = await broker.summaryForCiphertext("cipher", "rec-1", ENDPOINT);
    expect(summary.authorizationServer).toBe("https://accounts.google.com");
    expect(summary.status).toBe("reconnect");
  });
});
