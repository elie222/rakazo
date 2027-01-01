import { randomUUID } from "node:crypto";
import {
  EncryptedSecretStore,
  MCP_OAUTH_DEFAULT_CLIENTS_ROW,
  McpOAuthDefaultClientSettings,
  parseMcpOAuthDefaultClients,
} from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { asSystem, createDb } from "@rakazo/db";
import { expect, it } from "vitest";
import type { McpDefaultClientDeps } from "./mcp-default-clients.js";
import {
  getMcpDefaultClients,
  removeMcpDefaultClient,
  saveMcpDefaultClient,
} from "./mcp-default-clients.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

it.skipIf(!databaseUrl)(
  "saves default clients encrypted over the environment's, never shows a secret, and goes back",
  async () => {
    const db = createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    const userId = randomUUID();
    const email = `mcp-default-clients-${userId}@example.test`;
    const secrets = new EncryptedSecretStore("test-only-encryption-key");
    const environment = parseMcpOAuthDefaultClients(
      '{"https://env.example":{"client_id":"env-client","servers":["https://mcp.example.test"]}}',
    );
    const defaults = new McpOAuthDefaultClientSettings(db.prisma, secrets, environment);
    const deps = {
      prisma: db.prisma,
      secrets,
      jobs: {},
      env: { adminEmails: [email] },
      defaults,
    } as unknown as McpDefaultClientDeps;
    const admin: Actor = { userId, spaceId: "unused-space", email, isDeploymentOwner: false };
    const where = { id: MCP_OAUTH_DEFAULT_CLIENTS_ROW };
    try {
      await system.integrationProviderConfig.deleteMany({ where });
      await system.user.create({ data: { id: userId, name: "Admin", email, emailVerified: true } });
      expect(await getMcpDefaultClients(deps, admin)).toEqual({
        clients: [],
        fromEnvironment: true,
      });

      const saved = await saveMcpDefaultClient(deps, admin, {
        issuer: "https://issuer.example",
        clientId: "fake-client",
        clientSecret: "fake-client-secret",
        servers: ["https://mcp.example.test/mcp"],
      });
      expect(saved).toEqual({
        clients: [
          {
            issuer: "https://issuer.example/",
            clientId: "fake-client",
            secretSaved: true,
            servers: ["https://mcp.example.test"],
            scope: null,
            authorizationParams: null,
          },
        ],
        fromEnvironment: false,
      });
      expect(JSON.stringify(saved)).not.toContain("fake-client-secret");
      const row = await system.integrationProviderConfig.findUnique({ where });
      expect(row?.ciphertext).not.toContain("fake-client-secret");
      expect(await defaults.load()).toEqual({
        "https://issuer.example/": {
          client_id: "fake-client",
          client_secret: "fake-client-secret",
          servers: ["https://mcp.example.test"],
        },
      });

      // Changing the servers with the secret left blank keeps the saved secret.
      await saveMcpDefaultClient(deps, admin, {
        issuer: "https://issuer.example/",
        clientId: "fake-client",
        servers: ["https://mcp.example.test", "https://mcp2.example.test"],
      });
      expect((await defaults.load())["https://issuer.example/"]?.client_secret).toBe(
        "fake-client-secret",
      );

      await saveMcpDefaultClient(deps, admin, {
        issuer: "https://issuer.example/",
        clientId: "fake-client",
        clientSecret: "        ",
        servers: ["https://mcp.example.test"],
      });
      expect((await defaults.load())["https://issuer.example/"]?.client_secret).toBe(
        "fake-client-secret",
      );
      await saveMcpDefaultClient(deps, admin, {
        issuer: "https://issuer.example/",
        clientId: "fake-client",
        clientSecret: "   ",
        servers: ["https://mcp.example.test"],
      });
      expect((await defaults.load())["https://issuer.example/"]?.client_secret).toBe(
        "fake-client-secret",
      );

      await expect(
        saveMcpDefaultClient(deps, admin, {
          issuer: "https://issuer.example",
          clientId: "fake-client",
          clientSecret: "short",
          servers: ["https://mcp.example.test"],
        }),
      ).rejects.toThrow(/^(?!.*short)/s);

      expect(await removeMcpDefaultClient(deps, admin, "https://issuer.example")).toEqual({
        clients: [],
        fromEnvironment: true,
      });
      expect(await system.integrationProviderConfig.findUnique({ where })).toBeNull();
      expect(Object.keys(await defaults.load())).toEqual(["https://env.example/"]);
    } finally {
      await system.integrationProviderConfig.deleteMany({ where });
      await system.user.deleteMany({ where: { id: userId } });
      await db.prisma.$disconnect();
    }
  },
);
