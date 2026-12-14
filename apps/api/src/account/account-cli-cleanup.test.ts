import { connectablePersonalCli, personalCliCatalogEntries } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import { afterEach, expect, it, vi } from "vitest";
import type { SpaceDeletionDeps } from "../spaces/space-deletion.js";
import { queueAccountCliCleanup } from "./account-cli-cleanup.js";

afterEach(() => vi.unstubAllEnvs());

it("queues owner retirement when a legacy catalog cannot be decrypted", async () => {
  vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "");
  const entries = await personalCliCatalogEntries({
    prisma: { user: { count: async () => 1 } } as unknown as PrismaClient,
    billingEnabled: false,
    hostEligible: () => true,
  });
  const provider = entries.find(
    (entry) => connectablePersonalCli(entry.provider)?.descriptor.forOwnerHome,
  )?.provider;
  expect(provider).toBeDefined();
  const enqueue = vi.fn();
  const deps = {
    prisma: {
      userModelCredential: { findMany: async () => [{ provider, secretId: "old" }] },
      secret: { findFirst: async () => ({ ciphertext: "fixture" }) },
    },
    jobs: { enqueue },
  } as unknown as SpaceDeletionDeps;
  await queueAccountCliCleanup(deps, "owner");
  expect(enqueue).toHaveBeenCalledWith(
    expect.objectContaining({ payload: { deletedUserId: "owner" } }),
  );
});
