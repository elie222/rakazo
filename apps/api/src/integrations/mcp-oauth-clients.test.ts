import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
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
      findMany: vi.fn(async ({ where }: { where: { userId?: string; id?: { in: string[] } } }) =>
        [...oauthClients.values()]
          .filter(
            (c) =>
              (!where.userId || c.userId === where.userId) &&
              (!where.id?.in || where.id.in.includes(c.id)),
          )
          .map((c) => ({
            ...c,
            _count: {
              mcpServers: [...servers.values()].filter((s) => s.oauthClientRefId === c.id).length,
            },
          })),
      ),
      findFirst: vi.fn(async ({ where }: { where: { id: string; userId?: string } }) => {
        const c = oauthClients.get(where.id);
        if (!c) return null;
        if (where.userId && c.userId !== where.userId) return null;
        return {
          ...c,
          _count: {
            mcpServers: [...servers.values()].filter((s) => s.oauthClientRefId === c.id).length,
          },
        };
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
          return {
            ...row,
            _count: {
              mcpServers: [...servers.values()].filter((s) => s.oauthClientRefId === row.id).length,
            },
          };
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
          where?: { oauthClientRefId?: string; userId?: string; endpoint?: unknown };
        }) => {
          if (where?.oauthClientRefId) {
            return [...servers.values()]
              .filter(
                (s) =>
                  s.oauthClientRefId === where.oauthClientRefId &&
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
  it("creates, lists without exposing secrets, renames without clearing tokens, rotates credentials, and deletes cleanly", async () => {
    const h = harness();
    const created = await h.client.mcp.oauthClients.create({
      name: "Google (Personal)",
      clientId: "cid-google-1",
      clientSecret: "secret-google-1",
      scope: "openid email",
    });
    expect(created).toMatchObject({
      name: "Google (Personal)",
      clientId: "cid-google-1",
      hasSecret: true,
      authorizationServer: null,
      serverCount: 0,
    });
    expect(JSON.stringify(created)).not.toContain("secret-google-1");

    // Link a server with an active OAuth grant.
    const server = await h.client.mcp.servers.create({
      slug: "gmail",
      name: "Gmail",
      transport: "streamable_http",
      endpoint: "https://gmail.example.test/mcp",
      oauthClientRefId: created.id,
    });
    expect(server).toMatchObject({
      oauthClientId: "cid-google-1",
      oauthClientRefId: created.id,
      oauthClientName: "Google (Personal)",
    });

    // Simulate connected OAuth tokens on the server.
    h.secrets.set("srv-oauth-sec", {
      id: "srv-oauth-sec",
      ciphertext: "cipher-srv-oauth",
      plaintext: JSON.stringify({
        oauth: { tokens: { access_token: "live-token", token_type: "Bearer" } },
      }),
    });
    h.servers.get(server.id)!.secretId = "srv-oauth-sec";
    h.oauthClients.get(created.id)!.authorizationServer = "https://accounts.google.example.test/";

    const listed = await h.client.mcp.oauthClients.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ name: "Google (Personal)", serverCount: 1, hasSecret: true });

    // Rename ONLY: linked server keeps its OAuth tokens and revision!
    const renamed = await h.client.mcp.oauthClients.update({
      id: created.id,
      name: "Google (Main)",
    });
    expect(renamed.name).toBe("Google (Main)");
    expect(h.servers.get(server.id)!.revision).toBe(1);
    expect(h.secrets.get("srv-oauth-sec")?.plaintext).toContain("live-token");

    // Rotate clientSecret: linked server's OAuth tokens are cleared and revision increments!
    const rotated = await h.client.mcp.oauthClients.update({
      id: created.id,
      clientSecret: "secret-google-2",
    });
    expect(rotated.hasSecret).toBe(true);
    expect(rotated.authorizationServer).toBe("https://accounts.google.example.test/");
    expect(h.servers.get(server.id)!.revision).toBe(2);
    const afterRotateSecret = h.secrets.get(h.servers.get(server.id)!.secretId!)!;
    expect(JSON.parse(afterRotateSecret.plaintext).oauth).toBeUndefined();
    expect(JSON.parse(afterRotateSecret.plaintext).oauthGeneration).toBe(1);

    // A new client ID keeps the issuer, which a stdio server cannot rediscover.
    const changedId = await h.client.mcp.oauthClients.update({
      id: created.id,
      clientId: "cid-google-2",
    });
    expect(changedId.clientId).toBe("cid-google-2");
    expect(changedId.authorizationServer).toBe("https://accounts.google.example.test/");
    expect(h.servers.get(server.id)!.revision).toBe(3);

    // Remove detaches server, bumps revision, and removes the client and its secret.
    const clientSecretId = h.oauthClients.get(created.id)!.secretId!;
    await h.client.mcp.oauthClients.remove({ id: created.id });
    expect(h.oauthClients.has(created.id)).toBe(false);
    expect(h.secrets.has(clientSecretId)).toBe(false);
    expect(h.servers.get(server.id)!.oauthClientRefId).toBeNull();
    expect(h.servers.get(server.id)!.revision).toBe(4);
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
