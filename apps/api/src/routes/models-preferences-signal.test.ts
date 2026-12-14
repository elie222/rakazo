import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { accountPreferencesChangesScope } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
};

const unpausedSpace = { findUnique: async () => null };

describe("models preference change signals", () => {
  it("signals account preferences after renaming a model connection", async () => {
    const publishSpaceChange = vi.fn(async () => {});
    const client = createRouterClient(
      createRouter({
        prisma: {
          space: unpausedSpace,
          userModelCredential: {
            updateMany: vi.fn(async () => ({ count: 1 })),
          },
        },
        events: { publishSpaceChange },
      } as unknown as RouterDeps),
      { context: { actor } },
    );

    await client.models.rename({ credentialId: "cred-1", label: "Work OpenAI" });

    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(
      accountPreferencesChangesScope(actor.userId),
      "preferences",
    );
  });

  it("signals account preferences after disconnecting a model connection", async () => {
    const publishSpaceChange = vi.fn(async () => {});
    const tx = {
      userModelCredential: {
        findMany: vi.fn(async () => []),
      },
      userModelRoleChoice: {
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
      spaceModelRoleChoice: {
        deleteMany: vi.fn(async () => ({ count: 0 })),
      },
      $queryRaw: vi.fn(async () => [{ bypass: null, key: null, login: "app" }]),
      $executeRaw: vi.fn(async () => 0),
    };
    const client = createRouterClient(
      createRouter({
        prisma: {
          space: unpausedSpace,
          $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
        },
        oauthLogins: {
          cancelProvider: vi.fn(async () => {}),
        },
        events: { publishSpaceChange },
      } as unknown as RouterDeps),
      { context: { actor } },
    );

    await client.models.disconnect({ provider: "openai" });

    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(
      accountPreferencesChangesScope(actor.userId),
      "preferences",
    );
  });

  it("signals account preferences after changing a media model", async () => {
    const publishSpaceChange = vi.fn(async () => {});
    const credential = {
      id: "cred-1",
      provider: "openai",
      label: "OpenAI",
      authType: "api_key",
      baseUrl: null,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    };
    const tx = {
      userModelRoleChoice: {
        findMany: vi.fn(async () => []),
        deleteMany: vi.fn(async () => ({ count: 0 })),
        createMany: vi.fn(async () => ({ count: 1 })),
      },
      spaceModelRoleChoice: {
        findMany: vi.fn(async () => []),
      },
      $queryRaw: vi.fn(async () => [{ locked: 1 }]),
    };
    const client = createRouterClient(
      createRouter({
        prisma: {
          space: unpausedSpace,
          userModelRoleChoice: {
            findUnique: vi.fn(async () => null),
            findMany: vi.fn(async () => []),
            upsert: vi.fn(async () => ({})),
          },
          userModelCredential: {
            findMany: vi.fn(async () => [credential]),
          },
          $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
        },
        events: { publishSpaceChange },
      } as unknown as RouterDeps),
      { context: { actor } },
    );

    await client.models.setMedia({
      role: "image",
      scope: "account",
      credentialId: "cred-1",
      modelId: "gpt-image-1",
    });

    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(
      accountPreferencesChangesScope(actor.userId),
      "preferences",
    );
  });
});

it.skipIf(process.platform !== "linux")(
  "keeps explicit bot funding when another personal profile could take over",
  async () => {
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
    try {
      const provider = "antigravity-cli";
      const remove = vi.fn(async () => {
        throw new Error("Deleted an explicitly pinned connection.");
      });
      let archivedAt: Date | null = null;
      const tx = {
        userModelCredential: {
          findMany: async () => [
            { id: "first", secretId: "personal" },
            { id: "second", secretId: "other" },
          ],
          deleteMany: remove,
        },
        userModelRoleChoice: { deleteMany: async () => ({ count: 0 }) },
        spaceModelRoleChoice: { deleteMany: async () => ({ count: 0 }) },
        secret: { findMany: async () => [{ id: "personal", ciphertext: "fixture" }] },
        bot: {
          findMany: vi.fn(async ({ where }: { where: { archivedAt?: null } }) =>
            where.archivedAt === null && archivedAt
              ? []
              : [
                  {
                    name: "Research",
                    archivedAt,
                    userId: actor.userId,
                    space: { memberships: [] },
                    members: [],
                  },
                ],
          ),
        },
        $queryRaw: async () => [{ bypass: null, key: null, login: "app" }],
        $executeRaw: async () => 0,
      };
      const client = createRouterClient(
        createRouter({
          prisma: {
            space: unpausedSpace,
            $transaction: async (work: (db: typeof tx) => Promise<unknown>) => work(tx),
          },
          secrets: { load: async () => JSON.stringify({ kind: "cli", profileId: "fixture" }) },
          oauthLogins: { cancelProvider: async () => {} },
        } as unknown as RouterDeps),
        { context: { actor } },
      );
      await expect(client.models.disconnect({ provider, credentialId: "first" })).rejects.toThrow(
        "Choose another model connection for Research",
      );
      expect(tx.bot.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            modelCredentialId: { in: ["first"] },
            space: { memberships: { some: { userId: actor.userId } } },
          }),
        }),
      );
      archivedAt = new Date(0);
      await expect(client.models.disconnect({ provider, credentialId: "first" })).rejects.toThrow(
        "Restore Research",
      );
      expect(remove).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
