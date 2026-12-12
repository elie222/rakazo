import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import { accountPreferencesChangesScope } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

vi.mock("./shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shared.js")>();
  return {
    ...actual,
    meDto: vi.fn(async () => ({
      ticketBoardEnabled: true,
      userId: "user-1",
      email: "user@rakazo.test",
      name: "User",
      spaceId: "space-1",
      isDeploymentOwner: true,
      needsModel: false,
      defaultProvider: "openai",
      defaultModel: "gpt-4o",
      hostCredentialProvider: "local",
      hostCredentialSource: "env",
      computerHost: "docker",
      canChooseHostComputer: false,
      sandboxProvider: "docker",
      avatarStyle: "robot",
      billingEnabled: false,
      labs: [],
      botAvatarSet: "rakazo",
      timezone: null,
      locale: null,
    })),
  };
});

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
};

const unpausedSpace = { findUnique: async () => null };

describe("preferences realtime signals", () => {
  it("signals account preferences when updating labs or locale", async () => {
    const publishSpaceChange = vi.fn(async () => {});
    const client = createRouterClient(
      createRouter({
        prisma: {
          space: unpausedSpace,
          $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
            fn({
              $queryRaw: vi.fn(async () => [{ labs: [] }]),
              user: { update: vi.fn(async () => ({ id: actor.userId })) },
            }),
          ),
          user: {
            update: vi.fn(async () => ({ id: actor.userId })),
          },
          textedCodeRelay: { count: vi.fn(async () => 0) },
        },
        events: { publishSpaceChange },
      } as unknown as RouterDeps),
      { context: { actor } },
    );

    await client.preferences.update({
      labToggle: { feature: "board", enabled: true },
      locale: "fr",
    });

    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(
      accountPreferencesChangesScope(actor.userId),
      "preferences",
    );
  });

  it("signals account preferences only when adoptTimezone sets a timezone", async () => {
    const publishSpaceChange = vi.fn(async () => {});
    const updateMany = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const client = createRouterClient(
      createRouter({
        prisma: {
          space: unpausedSpace,
          user: { updateMany },
        },
        events: { publishSpaceChange },
      } as unknown as RouterDeps),
      { context: { actor } },
    );

    await client.preferences.adoptTimezone({ timezone: "UTC" });
    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(
      accountPreferencesChangesScope(actor.userId),
      "preferences",
    );

    await client.preferences.adoptTimezone({ timezone: "America/New_York" });
    expect(publishSpaceChange).toHaveBeenCalledOnce();
  });
});
