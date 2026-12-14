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

function setupRouter(publishSpaceChange: ReturnType<typeof vi.fn>) {
  const spaceRow = {
    id: actor.spaceId,
    ownerUserId: actor.userId,
    organizationId: null,
    deletingAt: null,
    modelsOverrideEnabled: false,
    voiceOverrideEnabled: false,
    credentialsOverrideEnabled: false,
    confirmationsOverrideEnabled: false,
  };
  const tx = {
    space: {
      findFirst: vi.fn(async () => spaceRow),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        ...spaceRow,
        ...data,
      })),
    },
    spaceMember: {
      findFirst: vi.fn(async () => ({ role: "owner" })),
    },
    userModelCredential: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    spaceSettingOverride: {
      findUnique: vi.fn(async () => ({ setting: "override" })),
      delete: vi.fn(async () => ({})),
      findMany: vi.fn(async () => []),
    },
    spaceConfirmationSetting: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    spaceVoiceSetting: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    spaceVoicePreference: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    actionApprovalRule: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    actionAutoReviewPreference: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    spaceModelRoleChoice: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    vaultCredential: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    $queryRaw: vi.fn(async () => [{ locked: 1 }]),
  };
  return createRouterClient(
    createRouter({
      prisma: {
        space: unpausedSpace,
        $transaction: vi.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
      },
      events: { publishSpaceChange },
    } as unknown as RouterDeps),
    { context: { actor } },
  );
}

describe("spaceSettings.setOverride realtime signals", () => {
  it.each(["models", "voice", "credentials", "confirmations"] as const)(
    "signals account preferences when toggling %s override",
    async (setting) => {
      const publishSpaceChange = vi.fn(async () => {});
      const client = setupRouter(publishSpaceChange);

      await client.spaceSettings.setOverride({ setting, enabled: false });

      expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(
        accountPreferencesChangesScope(actor.userId),
        "preferences",
      );
    },
  );
});
