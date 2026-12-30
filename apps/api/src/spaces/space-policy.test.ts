import type { ModelCatalogEntry } from "@rakazo/contracts";
import { NO_SPACE_POLICY } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { lockableSpacePolicy, ModelNotLockableError } from "./space-policy.js";

describe("lockableSpacePolicy", () => {
  const prisma = {
    spacePolicy: { findUnique: async () => null },
    spaceMember: { findUnique: async () => ({ role: "owner" }) },
  } as unknown as PrismaClient;
  const actor = { spaceId: "space-1", userId: "owner-1" };
  const catalog = async () =>
    [
      { provider: "hosted", id: "shared", label: "Shared", managed: true },
      { provider: "hosted", id: "personal", label: "Personal" },
    ] as ModelCatalogEntry[];
  const lock = (modelId: string) =>
    lockableSpacePolicy(
      prisma,
      actor,
      { ...NO_SPACE_POLICY, model: { provider: "hosted", modelId } },
      catalog,
    );

  it("locks a model the deployment runs for every member", async () => {
    await expect(lock("shared")).resolves.toMatchObject({
      model: { provider: "hosted", modelId: "shared" },
    });
  });

  it("refuses a model only the owner's own connection runs", async () => {
    await expect(lock("personal")).rejects.toBeInstanceOf(ModelNotLockableError);
  });
});
