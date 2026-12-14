import type { Actor } from "@autobots/contracts";
import { accountPreferencesChangesScope } from "@autobots/db";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@autobots.test",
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
});
