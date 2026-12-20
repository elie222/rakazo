import { randomUUID } from "node:crypto";
import type { ManagedConnectorProvider } from "@rakazo/adapter-kit";
import { EncryptedSecretStore, IntegrationProviderSettings } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { asSystem, createDb } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { updateDeploymentModelSettings } from "../models/deployment-model-settings.js";
import type { RouterDeps } from "../router.js";
import {
  connectCloudAccount,
  disconnectCloudAccount,
  listCloudAccounts,
} from "./cloud-accounts.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

it.skipIf(!databaseUrl)(
  "saves one token for computers, the default model and apps, and puts all three back",
  async () => {
    const db = createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    const userId = randomUUID();
    const email = `cloud-account-${userId}@example.test`;
    const secrets = new EncryptedSecretStore("test-only-encryption-key");
    const actionGateway = {
      listConnectedExternalIds: vi.fn(async () => []),
    } as unknown as ManagedConnectorProvider;
    const deps = {
      prisma: db.prisma,
      secrets,
      jobs: {},
      sandbox: {},
      modelConnectionFetch: vi.fn(async () => Response.json({ data: [] })),
      modelConnectionCheck: vi.fn(async () => undefined),
      verifyConnection: vi.fn(async () => undefined),
      integrationSettings: new IntegrationProviderSettings(
        db.prisma,
        secrets,
        "test-identity",
        {},
        () => actionGateway,
      ),
      env: { adminEmails: [email], sandboxProvider: "docker", computerSettingsEnabled: true },
    } as unknown as RouterDeps;
    const admin: Actor = { userId, spaceId: "unused-space", email, isDeploymentOwner: false };
    const before = await system.deploymentSettings.findUnique({ where: { id: "default" } });
    try {
      await system.user.create({
        data: { id: userId, name: "Admin", email, emailVerified: true },
      });
      await updateDeploymentModelSettings(deps, admin, {
        provider: "anthropic",
        modelId: "claude-sonnet-5",
        apiKey: "fake-anthropic-key",
      });
      const account = { id: "digitalocean", name: "DigitalOcean", keyPlaceholder: "dop_v1_…" };
      expect(await listCloudAccounts(deps, admin)).toEqual([
        { ...account, connected: false, inUse: false, replaces: ["model"] },
      ]);
      await expect(
        connectCloudAccount(deps, admin, { provider: "digitalocean", token: "dop_v1_fake-token" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(
        (await system.deploymentSettings.findUnique({ where: { id: "default" } }))
          ?.deploymentModelProvider,
      ).toBe("anthropic");

      expect(
        await connectCloudAccount(deps, admin, {
          provider: "digitalocean",
          token: "dop_v1_fake-token",
          replace: true,
        }),
      ).toEqual([{ ...account, connected: true, inUse: true, replaces: [] }]);
      expect(
        await system.deploymentSettings.findUnique({ where: { id: "default" } }),
      ).toMatchObject({
        computerProvider: "digitalocean",
        deploymentModelProvider: "digitalocean",
        deploymentModelId: "kimi-k2.6",
      });
      expect(
        await system.integrationProviderConfig.findUnique({ where: { id: "digitalocean" } }),
      ).toBeTruthy();

      expect(await disconnectCloudAccount(deps, admin, "digitalocean")).toEqual([
        { ...account, connected: false, inUse: false, replaces: [] },
      ]);
      expect(
        await system.deploymentSettings.findUnique({ where: { id: "default" } }),
      ).toMatchObject({
        computerProvider: null,
        computerProviderCipher: null,
        deploymentModelProvider: null,
        deploymentModelCredentialCipher: null,
      });
      expect(
        await system.integrationProviderConfig.findUnique({ where: { id: "digitalocean" } }),
      ).toBeNull();
    } finally {
      await system.integrationProviderConfig.deleteMany({ where: { id: "digitalocean" } });
      await system.deploymentSettings.update({
        where: { id: "default" },
        data: {
          computerProvider: before?.computerProvider ?? null,
          computerProviderCipher: before?.computerProviderCipher ?? null,
          deploymentModelProvider: before?.deploymentModelProvider ?? null,
          deploymentModelId: before?.deploymentModelId ?? null,
          deploymentModelCredentialCipher: before?.deploymentModelCredentialCipher ?? null,
        },
      });
      await system.user.deleteMany({ where: { id: userId } });
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  },
);
