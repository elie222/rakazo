import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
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

describe("capabilities personal realtime signals", () => {
  it("signals space capabilities when removing a personal install", async () => {
    const publishSpaceChange = vi.fn(async () => {});
    const tx = {
      space: { findUnique: vi.fn(async () => null) },
      $queryRaw: vi.fn(async () => []),
      $executeRaw: vi.fn(async () => 0),
      capabilityInstall: {
        findFirst: vi.fn(async () => ({
          id: "inst-1",
          kind: "skill",
          organizationId: null,
          secretId: null,
        })),
        delete: vi.fn(async () => ({ id: "inst-1" })),
      },
    };
    const client = createRouterClient(
      createRouter({
        prisma: {
          space: unpausedSpace,
          $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
        },
        events: { publishSpaceChange, notify: vi.fn(async () => {}) },
      } as unknown as RouterDeps),
      { context: { actor } },
    );

    await client.capabilities.remove({ id: "inst-1" });

    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(actor.spaceId, "capabilities");
  });
});
