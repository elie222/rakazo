import { randomUUID } from "node:crypto";
import { EncryptedSecretStore, McpOAuthBroker } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { asSystem, createDb, runAsTenant } from "@rakazo/db";
import { expect, it } from "vitest";
import type { RouterDeps } from "../router.js";
import { computerContext } from "../routes/shared.js";
import {
  createMcpOAuthClient,
  listMcpOAuthClients,
  removeMcpOAuthClient,
  updateMcpOAuthClient,
} from "./mcp-oauth-clients.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

it.skipIf(!databaseUrl)(
  "persists saved OAuth clients with RLS isolation, cleans up secrets, and detaches linked servers",
  async () => {
    const db = createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    const secrets = new EncryptedSecretStore("test-only-encryption-key");
    const suffix = randomUUID();
    const userA = `user-a-${suffix}`;
    const userB = `user-b-${suffix}`;
    const orgId = `org-${suffix}`;
    const spaceA = `space-a-${suffix}`;
    const spaceB = `space-b-${suffix}`;
    const spaceA2 = `space-a2-${suffix}`;
    const actorA: Actor = {
      userId: userA,
      spaceId: spaceA,
      email: `a-${suffix}@example.test`,
      isDeploymentOwner: false,
    };
    const actorB: Actor = {
      userId: userB,
      spaceId: spaceB,
      email: `b-${suffix}@example.test`,
      isDeploymentOwner: false,
    };
    const deps = {
      prisma: db.prisma,
      secrets,
      env: {},
      remoteConnectors: {
        resolveHostname: async () => [{ address: "203.0.113.10", family: 4 }],
      },
    } as unknown as RouterDeps;

    try {
      await system.user.createMany({
        data: [
          { id: userA, name: "User A", email: actorA.email, emailVerified: true },
          { id: userB, name: "User B", email: actorB.email, emailVerified: true },
        ],
      });
      await system.organization.create({
        data: { id: orgId, name: "Test Org", slug: `org-${suffix}`, createdAt: new Date() },
      });
      await system.space.createMany({
        data: [
          { id: spaceA, name: "Space A", organizationId: orgId, isDefault: true },
          { id: spaceB, name: "Space B", organizationId: orgId, isDefault: false },
          { id: spaceA2, name: "Space A2", organizationId: orgId, isDefault: false },
        ],
      });

      const created = await runAsTenant(actorA, () =>
        createMcpOAuthClient(deps, actorA, {
          name: "Google (Personal)",
          clientId: "cid-pg-1",
          clientSecret: "pg-secret-value-1",
          authorizationServer: "https://accounts.example.test",
        }),
      );
      expect(created.hasSecret).toBe(true);
      expect(created.authorizationServer).toBe("https://accounts.example.test/");

      // User B cannot see or mutate User A's saved client.
      expect(await runAsTenant(actorB, () => listMcpOAuthClients(deps, actorB))).toEqual([]);
      await expect(
        runAsTenant(actorB, () =>
          updateMcpOAuthClient(deps, actorB, { id: created.id, name: "Stolen" }),
        ),
      ).rejects.toThrow();

      // Link a server for User A and verify serverCount + summary resolution.
      const server = await runAsTenant(actorA, () =>
        db.prisma.mcpServer.create({
          data: {
            spaceId: spaceA,
            userId: userA,
            slug: `gmail-${suffix.slice(0, 8)}`,
            name: "Gmail",
            transport: "streamable_http",
            endpoint: "https://gmail.example.test/mcp",
            oauthClientRefId: created.id,
          },
        }),
      );
      const broker = new McpOAuthBroker(db.prisma, secrets);
      const summary = await runAsTenant(actorA, () => broker.summaryFor(server, actorA));
      expect(summary).toMatchObject({
        clientId: "cid-pg-1",
        authorizationServer: "https://accounts.example.test/",
        oauthClientRefId: created.id,
        oauthClientName: "Google (Personal)",
      });

      // Renaming keeps the linked server's revision intact.
      await runAsTenant(actorA, () =>
        updateMcpOAuthClient(deps, actorA, { id: created.id, name: "Google (Primary)" }),
      );
      const afterRename = await system.mcpServer.findUniqueOrThrow({ where: { id: server.id } });
      expect(afterRename.revision).toBe(1);

      // New credentials sign out a linked server in another Space too, keeping the rest of its
      // material and replacing its secret where it was.
      const otherSpaceSecret = await secrets.put(
        JSON.stringify({
          headers: { "X-Team": "kept" },
          oauth: { tokens: { access_token: "old-token", token_type: "Bearer" } },
        }),
        computerContext({ ...actorA, spaceId: spaceA2 }, "mcp", "test"),
      );
      await system.secret.create({
        data: {
          id: otherSpaceSecret.id,
          ciphertext: otherSpaceSecret.ciphertext,
          userId: userA,
          spaceId: spaceA2,
          kind: "mcp",
        },
      });
      const otherSpaceServer = await system.mcpServer.create({
        data: {
          spaceId: spaceA2,
          userId: userA,
          slug: `drive-${suffix.slice(0, 8)}`,
          name: "Drive",
          transport: "streamable_http",
          endpoint: "https://drive.example.test/mcp",
          oauthClientRefId: created.id,
          secretId: otherSpaceSecret.id,
        },
      });
      await runAsTenant(actorA, () =>
        updateMcpOAuthClient(deps, actorA, { id: created.id, clientSecret: "pg-secret-value-2" }),
      );
      const signedOut = await system.mcpServer.findUniqueOrThrow({
        where: { id: otherSpaceServer.id },
        include: { secret: true },
      });
      expect(signedOut.revision).toBe(otherSpaceServer.revision + 1);
      expect(signedOut.secret).toMatchObject({ userId: userA, spaceId: spaceA2 });
      expect(
        JSON.parse(await secrets.load(signedOut.secret!.ciphertext, signedOut.secret!.id)),
      ).toEqual({
        headers: { "X-Team": "kept" },
        oauthGeneration: 1,
      });
      expect(await system.secret.findUnique({ where: { id: otherSpaceSecret.id } })).toBeNull();

      // Removing detaches the server, bumps its revision, and deletes the client secret row.
      const clientRow = await system.mcpOAuthClient.findUniqueOrThrow({
        where: { id: created.id },
      });
      await runAsTenant(actorA, () => removeMcpOAuthClient(deps, actorA, created.id));
      expect(await system.mcpOAuthClient.findUnique({ where: { id: created.id } })).toBeNull();
      expect(await system.secret.findUnique({ where: { id: clientRow.secretId! } })).toBeNull();
      const afterRemove = await system.mcpServer.findUniqueOrThrow({ where: { id: server.id } });
      expect(afterRemove.oauthClientRefId).toBeNull();
      expect(afterRemove.revision).toBe(3);
    } finally {
      await system.mcpServer.deleteMany({ where: { userId: { in: [userA, userB] } } });
      await system.mcpOAuthClient.deleteMany({ where: { userId: { in: [userA, userB] } } });
      await system.secret.deleteMany({ where: { userId: { in: [userA, userB] } } });
      await system.space.deleteMany({ where: { id: { in: [spaceA, spaceB, spaceA2] } } });
      await system.organization.deleteMany({ where: { id: orgId } });
      await system.user.deleteMany({ where: { id: { in: [userA, userB] } } });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  },
);
