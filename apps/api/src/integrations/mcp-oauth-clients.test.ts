import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { createLogger, createTestSink, installLogger } from "@rakazo/logging";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router-test-support.js";

function harness(options: { organizationId?: string | null; isAdmin?: boolean } = {}) {
  let seq = 0;
  const secrets = new Map<string, { id: string; ciphertext: string; plaintext: string }>();
  const oauthClients = new Map<
    string,
    {
      id: string;
      userId: string;
      name: string;
      clientId: string;
      authorizationServer: string | null;
      secretId: string | null;
      createdAt: Date;
      updatedAt: Date;
    }
  >();
  const servers = new Map<
    string,
    {
      id: string;
      spaceId: string | null;
      userId: string | null;
      organizationId: string | null;
      slug: string;
      name: string;
      description: string;
      transport: string;
      endpoint: string | null;
      command: string | null;
      args: unknown[];
      hasArgs: boolean;
      env: Record<string, boolean>;
      files: Record<string, boolean>;
      headers: Record<string, boolean>;
      secretId: string | null;
      oauthClientRefId: string | null;
      enabled: boolean;
      verbatimResults: boolean;
      revision: number;
      healthStatus: string;
      healthMessage: string | null;
      healthToolCount: number | null;
      healthCheckedAt: Date | null;
      allSpaces: boolean;
      allBots: boolean;
      createdAt: Date;
      updatedAt: Date;
    }
  >();
  const deletedSessions: Array<unknown> = [];

  const secretStore = {
    put: vi.fn(async (plaintext: string) => {
      seq += 1;
      const id = `sec-${seq}`;
      const ciphertext = `cipher-${seq}`;
      secrets.set(id, { id, ciphertext, plaintext });
      return { id, ciphertext };
    }),
    load: vi.fn(async (ciphertext: string, recordId?: string) => {
      if (recordId && secrets.has(recordId)) return secrets.get(recordId)!.plaintext;
      const match = [...secrets.values()].find((s) => s.ciphertext === ciphertext);
      if (match) return match.plaintext;
      throw new Error(`Unknown secret ${ciphertext}`);
    }),
    delete: vi.fn(async () => undefined),
    isRemote: () => false,
  };

  const prisma = {
    spacePolicy: { findUnique: async () => null, findMany: async () => [] },
    user: {
      findUnique: vi.fn(async () => ({ email: "owner@example.test", emailVerified: true })),
    },
    deploymentSettings: {
      findUnique: vi.fn(async () => ({ ownerUserId: "user-1" })),
    },
    space: {
      findUnique: vi.fn(async () =>
        options.organizationId ? { organizationId: options.organizationId } : null,
      ),
    },
    member: {
      findFirst: vi.fn(async () => (options.organizationId ? { role: "admin" } : null)),
    },
    mcpOAuthClient: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { userId?: string; id?: { in: string[] }; authorizationServer?: null };
        }) =>
          [...oauthClients.values()]
            .filter(
              (c) =>
                (!where.userId || c.userId === where.userId) &&
                (!where.id?.in || where.id.in.includes(c.id)) &&
                (where.authorizationServer !== null || c.authorizationServer === null),
            )
            .map((c) => ({ ...c })),
      ),
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId?: string } }) => {
        const c = oauthClients.get(where.id);
        if (!c) return null;
        if (where.userId && c.userId !== where.userId) return null;
        return { ...c };
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        seq += 1;
        const row = {
          id: `client-${seq}`,
          userId: String(data.userId),
          name: String(data.name),
          clientId: String(data.clientId),
          authorizationServer: (data.authorizationServer as string | null) ?? null,
          secretId: (data.secretId as string | null) ?? null,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        };
        oauthClients.set(row.id, row);
        return { ...row };
      }),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = oauthClients.get(where.id)!;
          Object.assign(row, data, { updatedAt: new Date(1000) });
          return { ...row };
        },
      ),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = oauthClients.get(where.id)!;
        oauthClients.delete(where.id);
        return row;
      }),
    },
    mcpServer: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where?: {
            oauthClientRefId?: string | { in: string[] };
            userId?: string;
            endpoint?: unknown;
          };
        }) => {
          const ref = where?.oauthClientRefId;
          if (ref) {
            const refs = typeof ref === "string" ? [ref] : ref.in;
            return [...servers.values()]
              .filter(
                (s) =>
                  refs.includes(s.oauthClientRefId ?? "") &&
                  (!where.userId || s.userId === where.userId),
              )
              .map((s) => ({ ...s }));
          }
          if (where && "organization" in where) return [];
          return [...servers.values()].map((s) => ({ ...s, availableIn: [] }));
        },
      ),
      findFirst: vi.fn(async ({ where }: { where: { id?: string } }) => {
        if (!where.id) return null;
        const s = servers.get(where.id);
        return s ? { ...s } : null;
      }),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        seq += 1;
        const row = {
          id: `srv-${seq}`,
          spaceId: (data.spaceId as string | null) ?? null,
          userId: (data.userId as string | null) ?? null,
          organizationId: (data.organizationId as string | null) ?? null,
          slug: String(data.slug),
          name: String(data.name),
          description: String(data.description ?? ""),
          transport: String(data.transport),
          endpoint: (data.endpoint as string | null) ?? null,
          command: (data.command as string | null) ?? null,
          args: [],
          hasArgs: Boolean(data.hasArgs),
          env: (data.env as Record<string, boolean>) ?? {},
          files: (data.files as Record<string, boolean>) ?? {},
          headers: (data.headers as Record<string, boolean>) ?? {},
          secretId: (data.secretId as string | null) ?? null,
          oauthClientRefId: (data.oauthClientRefId as string | null) ?? null,
          enabled: data.enabled !== false,
          verbatimResults: Boolean(data.verbatimResults),
          revision: 1,
          healthStatus: "unknown",
          healthMessage: null,
          healthToolCount: null,
          healthCheckedAt: null,
          allSpaces: Boolean(data.allSpaces),
          allBots: Boolean(data.allBots),
          createdAt: new Date(0),
          updatedAt: new Date(0),
        };
        servers.set(row.id, row);
        return { ...row };
      }),
      update: vi.fn(
        async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const row = servers.get(where.id)!;
          const { revision, ...rest } = data as { revision?: { increment: number } };
          Object.assign(row, rest);
          if (revision?.increment) row.revision += revision.increment;
          return { ...row };
        },
      ),
    },
    mcpServerSpace: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
    mcpOAuthSession: {
      deleteMany: vi.fn(async (arg: unknown) => {
        deletedSessions.push(arg);
        return { count: 1 };
      }),
    },
    secret: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in
          .map((id) => secrets.get(id))
          .filter((s): s is NonNullable<typeof s> => Boolean(s))
          .map((s) => ({ id: s.id, ciphertext: s.ciphertext })),
      ),
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = secrets.get(where.id);
        return row ? { id: row.id, ciphertext: row.ciphertext } : null;
      }),
      create: vi.fn(async ({ data }: { data: { id: string; ciphertext: string } }) => data),
      deleteMany: vi.fn(async ({ where }: { where: { id: string } }) => {
        secrets.delete(where.id);
        return { count: 1 };
      }),
      count: vi.fn(
        async ({ where }: { where: { ciphertext: string } }) =>
          [...secrets.values()].filter((s) => s.ciphertext === where.ciphertext).length,
      ),
    },
    botSecret: { count: async () => 0 },
    vaultCredential: { count: async () => 0 },
    integrationProviderConfig: { count: async () => 0 },
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run(prisma)),
  } as unknown as PrismaClient;

  const actor: Actor = {
    spaceId: "space-1",
    userId: "user-1",
    email: "owner@example.test",
    isDeploymentOwner: options.isAdmin ?? true,
  };
  const deps = {
    prisma,
    secrets: secretStore,
    remoteConnectors: {
      resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
    },
    env: {
      defaultProvider: "fake",
      defaultModel: "fake-model",
      webOrigin: "http://127.0.0.1:5173",
      screenProxySecret: "fake-test-secret",
      sandboxProvider: "fake",
      mcpStdioEnabled: true,
      mcpStdioAllowedCommands: ["npx"],
      adminEmails: options.isAdmin === false ? [] : ["owner@example.test"],
    },
    dataDir: "/tmp/rakazo-router-test",
  } as unknown as RouterDeps;

  const client = createRouterClient(createRouter(deps), { context: { actor } as never });
  return { client, actor, secrets, oauthClients, servers, deletedSessions };
}

describe("MCP saved OAuth clients API", () => {
  // Listing, renaming, rotating and removing a linked client are covered against PostgreSQL in
  // mcp-oauth-clients.postgres.test.ts.
  it("never returns a saved client's secret, and a new client ID needs its own secret but keeps the issuer", async () => {
    const h = harness();
    const created = await h.client.mcp.oauthClients.create({
      name: "Google (Personal)",
      clientId: "cid-google-1",
      clientSecret: "secret-google-1",
      authorizationServer: "https://accounts.google.example.test",
    });
    expect(created).toMatchObject({ hasSecret: true, serverCount: 0 });
    expect(JSON.stringify(created)).not.toContain("secret-google-1");

    await expect(
      h.client.mcp.oauthClients.update({ id: created.id, clientId: "cid-google-2" }),
    ).rejects.toThrow("when changing the client ID");

    // A stdio server cannot rediscover the issuer, so a new client ID keeps it.
    const changedId = await h.client.mcp.oauthClients.update({
      id: created.id,
      clientId: "cid-google-2",
      clientSecret: "secret-google-2",
    });
    expect(changedId).toMatchObject({
      clientId: "cid-google-2",
      authorizationServer: "https://accounts.google.example.test/",
    });
    expect(JSON.stringify(changedId)).not.toContain("secret-google-2");
  });

  it("lets go of a saved client no sign-in has bound when the server's address changes", async () => {
    const config = {
      slug: "gmail",
      name: "Gmail",
      transport: "streamable_http" as const,
      endpoint: "https://gmail.example.test/mcp",
    };
    const linked = async (authorizationServer?: string) => {
      const h = harness();
      const saved = await h.client.mcp.oauthClients.create({
        name: "Google",
        clientId: "cid-google",
        clientSecret: "secret-google",
        ...(authorizationServer ? { authorizationServer } : {}),
      });
      const srv = await h.client.mcp.servers.create({ ...config, oauthClientRefId: saved.id });
      await h.client.mcp.servers.update({
        id: srv.id,
        config: {
          ...config,
          endpoint: "https://mail.example.test/mcp",
          oauthClientRefId: saved.id,
        },
      });
      const refId = h.servers.get(srv.id)!.oauthClientRefId;
      return { refId, saved, kept: h.oauthClients.has(saved.id) };
    };

    const unbound = await linked();
    expect(unbound.refId).toBeNull();
    expect(unbound.kept).toBe(true);
    // One bound to its issuer cannot reach another, so it stays.
    const bound = await linked("https://accounts.google.example.test");
    expect(bound.refId).toBe(bound.saved.id);
  });

  it("replaces or removes a saved secret that cannot be read, but changes nothing else without it", async () => {
    const h = harness();
    const created = await h.client.mcp.oauthClients.create({
      name: "Google",
      clientId: "cid-google",
      clientSecret: "secret-google",
    });
    const unreadable = () => {
      const secretId = h.oauthClients.get(created.id)!.secretId!;
      h.secrets.get(secretId)!.plaintext = "not json";
    };
    unreadable();
    await expect(
      h.client.mcp.oauthClients.update({ id: created.id, scope: "mail" }),
    ).rejects.toThrow();
    await h.client.mcp.oauthClients.update({ id: created.id, clientSecret: "secret-new" });
    const secretId = h.oauthClients.get(created.id)!.secretId!;
    expect(JSON.parse(h.secrets.get(secretId)!.plaintext)).toEqual({ client_secret: "secret-new" });
    unreadable();
    expect(
      await h.client.mcp.oauthClients.update({ id: created.id, clearSecret: true }),
    ).toMatchObject({ hasSecret: false });
  });

  it("rejects attaching a personal saved OAuth client to an organization MCP server", async () => {
    const h = harness({ organizationId: "org-1" });
    const saved = await h.client.mcp.oauthClients.create({
      name: "Google (Personal)",
      clientId: "cid-1",
    });

    await expect(
      h.client.mcp.servers.createForOrganization({
        slug: "shared-docs",
        name: "Shared Docs",
        transport: "streamable_http",
        endpoint: "https://docs.example.test/mcp",
        oauthClientRefId: saved.id,
      }),
    ).rejects.toThrow("Saved OAuth clients can only be used with personal MCP servers.");

    const orgServer = await h.client.mcp.servers.createForOrganization({
      slug: "shared-docs",
      name: "Shared Docs",
      transport: "streamable_http",
      endpoint: "https://docs.example.test/mcp",
    });
    await expect(
      h.client.mcp.servers.update({
        id: orgServer.id,
        config: {
          slug: "shared-docs",
          name: "Shared Docs",
          transport: "streamable_http",
          endpoint: "https://docs.example.test/mcp",
          oauthClientRefId: saved.id,
        },
      }),
    ).rejects.toThrow("Saved OAuth clients can only be used with personal MCP servers.");
  });

  it("saves a new OAuth client with the server it links, and never for an organization server", async () => {
    const sink = createTestSink();
    installLogger(createLogger({ service: "rakazo-api", sinks: [sink] }));
    const h = harness({ organizationId: "org-1" });
    const draft = { name: "Google (Work)", clientId: "cid-work", clientSecret: "secret-work" };
    const server = await h.client.mcp.servers.create({
      slug: "gmail",
      name: "Gmail",
      transport: "streamable_http",
      endpoint: "https://gmail.example.test/mcp",
    });
    const updated = await h.client.mcp.servers.update({
      id: server.id,
      config: {
        slug: "gmail",
        name: "Gmail",
        transport: "streamable_http",
        endpoint: "https://gmail.example.test/mcp",
        newOAuthClient: draft,
      },
    });
    const [saved] = [...h.oauthClients.values()];
    expect(updated).toMatchObject({
      oauthClientRefId: saved?.id,
      oauthClientName: "Google (Work)",
      oauthClientId: "cid-work",
    });
    expect(h.secrets.get(saved!.secretId!)?.plaintext).toContain("secret-work");
    expect(JSON.stringify(updated)).not.toContain("secret-work");
    expect(
      sink.events
        .filter((event) => event.message === "security.event")
        .map((event) => [event["security.event.type"], event["security.event.metadata"]]),
    ).toEqual([
      ["credential.created", { procedure: "mcp.servers.create", kind: "mcp" }],
      ["credential.changed", { procedure: "mcp.servers.update", kind: "mcp", id: server.id }],
      ["credential.created", { procedure: "mcp.servers.update", kind: "mcp_oauth_client" }],
    ]);
    installLogger(createLogger({ service: "rakazo-api", level: "off", sinks: [] }));

    await expect(
      h.client.mcp.servers.createForOrganization({
        slug: "shared-docs",
        name: "Shared Docs",
        transport: "streamable_http",
        endpoint: "https://docs.example.test/mcp",
        newOAuthClient: { ...draft, name: "Shared" },
      }),
    ).rejects.toThrow("Saved OAuth clients can only be used with personal MCP servers.");
    expect(h.oauthClients.size).toBe(1);
  });

  it("rejects attaching another user's saved OAuth client and clears tokens when switching clients", async () => {
    const h = harness();
    h.oauthClients.set("other-users-client", {
      id: "other-users-client",
      userId: "user-2",
      name: "Other",
      clientId: "cid-other",
      authorizationServer: null,
      secretId: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });

    await expect(
      h.client.mcp.servers.create({
        slug: "gmail",
        name: "Gmail",
        transport: "streamable_http",
        endpoint: "https://gmail.example.test/mcp",
        oauthClientRefId: "other-users-client",
      }),
    ).rejects.toThrow();

    // Switching from inline client to saved client drops inline oauthClient and clears oauth tokens.
    const saved = await h.client.mcp.oauthClients.create({
      name: "Google (Personal)",
      clientId: "cid-saved",
    });
    const srv = await h.client.mcp.servers.create({
      slug: "gmail",
      name: "Gmail",
      transport: "streamable_http",
      endpoint: "https://gmail.example.test/mcp",
      oauthClient: { clientId: "cid-inline", clientSecret: "inline-secret" },
    });
    const prevSecret = h.secrets.get(h.servers.get(srv.id)!.secretId!)!;
    prevSecret.plaintext = JSON.stringify({
      ...JSON.parse(prevSecret.plaintext),
      oauth: { tokens: { access_token: "old-inline-token", token_type: "Bearer" } },
    });

    const updated = await h.client.mcp.servers.update({
      id: srv.id,
      config: {
        slug: "gmail",
        name: "Gmail",
        transport: "streamable_http",
        endpoint: "https://gmail.example.test/mcp",
        oauthClientRefId: saved.id,
      },
    });
    expect(updated).toMatchObject({
      oauthClientRefId: saved.id,
      oauthClientId: "cid-saved",
      oauthClientName: "Google (Personal)",
      oauthStatus: "none",
    });
    expect(h.servers.get(srv.id)!.secretId).toBeNull();
  });

  it("keeps the server's stored secret when its own OAuth client is saved for other servers", async () => {
    const config = {
      slug: "gmail",
      name: "Gmail",
      transport: "streamable_http" as const,
      endpoint: "https://gmail.example.test/mcp",
    };
    const inline = { clientId: "cid-inline", clientSecret: "inline-secret", scope: "mail" };
    const saveOwnClient = async (
      next: Partial<typeof config>,
      draft: { authorizationServer?: string; clientSecret?: string } = {},
    ) => {
      const h = harness();
      const srv = await h.client.mcp.servers.create({ ...config, oauthClient: inline });
      // Bound on first sign-in.
      const stored = h.secrets.get(h.servers.get(srv.id)!.secretId!)!;
      const material = JSON.parse(stored.plaintext);
      material.oauthClient.authorization_server = "https://auth.example.test/";
      stored.plaintext = JSON.stringify(material);
      await h.client.mcp.servers.update({
        id: srv.id,
        config: {
          ...config,
          ...next,
          newOAuthClient: { name: "Google", clientId: "cid-inline", ...draft },
        },
      });
      const [saved] = [...h.oauthClients.values()];
      return {
        authorizationServer: saved!.authorizationServer,
        payload: saved!.secretId ? JSON.parse(h.secrets.get(saved!.secretId)!.plaintext) : null,
      };
    };

    expect(await saveOwnClient({})).toEqual({
      authorizationServer: "https://auth.example.test/",
      payload: { client_secret: "inline-secret", scope: "mail" },
    });
    // A new secret for the same client keeps the issuer it is bound to.
    expect(await saveOwnClient({}, { clientSecret: "new-secret" })).toEqual({
      authorizationServer: "https://auth.example.test/",
      payload: { client_secret: "new-secret", scope: "mail" },
    });
    // The stored secret was issued by the old endpoint's authorization server.
    expect(await saveOwnClient({ endpoint: "https://other.example.test/mcp" })).toEqual({
      authorizationServer: null,
      payload: null,
    });
    expect(
      await saveOwnClient({}, { authorizationServer: "https://other-auth.example.test/" }),
    ).toEqual({ authorizationServer: "https://other-auth.example.test/", payload: null });
  });

  it("removes a linked saved OAuth client when the update sends a null client", async () => {
    const h = harness();
    const saved = await h.client.mcp.oauthClients.create({ name: "Google", clientId: "cid-saved" });
    const config = {
      slug: "gmail",
      name: "Gmail",
      transport: "streamable_http" as const,
      endpoint: "https://gmail.example.test/mcp",
    };
    const srv = await h.client.mcp.servers.create({ ...config, oauthClientRefId: saved.id });
    h.deletedSessions.length = 0;

    const updated = await h.client.mcp.servers.update({
      id: srv.id,
      config: { ...config, oauthClient: null },
    });
    expect(updated).toMatchObject({ oauthClientRefId: null, oauthClientId: null });
    expect(h.servers.get(srv.id)!.oauthClientRefId).toBeNull();
    expect(h.deletedSessions).toHaveLength(1);
  });

  it("accepts a bound saved OAuth client for stdio templates and rejects an unbound one", async () => {
    const h = harness();
    const unbound = await h.client.mcp.oauthClients.create({
      name: "Unbound",
      clientId: "cid-unbound",
    });
    await expect(
      h.client.mcp.servers.create({
        slug: "stdio-unbound",
        name: "Stdio Unbound",
        transport: "stdio",
        command: "npx",
        env: { TOKEN: "{{oauth.access_token}}" },
        oauthClientRefId: unbound.id,
      }),
    ).rejects.toThrow(
      "Saved OAuth client must have an authorization server for stdio MCP servers.",
    );

    const bound = await h.client.mcp.oauthClients.create({
      name: "Google Stdio",
      clientId: "cid-bound",
      authorizationServer: "https://accounts.google.example.test",
    });
    const stdio = await h.client.mcp.servers.create({
      slug: "stdio-bound",
      name: "Stdio Bound",
      transport: "stdio",
      command: "npx",
      env: { TOKEN: "{{oauth.access_token}}" },
      oauthClientRefId: bound.id,
    });
    expect(stdio).toMatchObject({
      oauthClientRefId: bound.id,
      oauthClientId: "cid-bound",
      oauthAuthorizationServer: "https://accounts.google.example.test/",
    });
  });
});
