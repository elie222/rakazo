import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { managedModelForUser } from "./managed-model.js";
import { deploymentModelRole, effectiveModelRole, selectConfiguredModel } from "./model-roles.js";

const env = {
  RAKAZO_MANAGED_MODEL_PROVIDER: "local",
  RAKAZO_MANAGED_MODEL: "qwen3-vl",
  RAKAZO_MANAGED_MODEL_FOR: "@company.com,oidc",
  RAKAZO_MANAGED_MODEL_ONLY: "true",
} as NodeJS.ProcessEnv;

function userPrisma(user: { email: string; providers: string[] } | null) {
  return {
    user: {
      findUnique: vi.fn(async () =>
        user
          ? { email: user.email, accounts: user.providers.map((providerId) => ({ providerId })) }
          : null,
      ),
    },
  } as unknown as Pick<PrismaClient, "user">;
}

describe("managed model", () => {
  it("returns the managed model only for matching accounts", async () => {
    await expect(
      managedModelForUser(
        userPrisma({ email: "a@company.com", providers: ["credential"] }),
        { userId: "u" },
        env,
      ),
    ).resolves.toEqual({ provider: "local", modelId: "qwen3-vl", only: true });
    await expect(
      managedModelForUser(
        userPrisma({ email: "a@example.org", providers: ["credential"] }),
        { userId: "u" },
        env,
      ),
    ).resolves.toBeNull();
    await expect(
      managedModelForUser(
        userPrisma({ email: "a@example.org", providers: ["oidc"] }),
        { userId: "u" },
        env,
      ),
    ).resolves.toEqual({ provider: "local", modelId: "qwen3-vl", only: true });
  });

  it("applies the managed model instead of the deployment default", () => {
    expect(
      deploymentModelRole("main", {
        settings: { defaultModelProvider: "openrouter", defaultModelId: "other" },
        managedModel: { provider: "local", modelId: "qwen3-vl" },
      }).primary,
    ).toEqual({ provider: "local", modelId: "qwen3-vl" });
  });

  it("forces the managed model for managed-only accounts and keeps their choices otherwise", () => {
    const managed = {
      managedModel: { provider: "local", modelId: "qwen3-vl" },
      managedOnly: true,
    };
    expect(
      selectConfiguredModel({
        override: { modelProvider: "openrouter", modelId: "other", thinkingLevel: null },
        overrideCredential: { id: "c" } as never,
        main: { provider: "openrouter", modelId: "other", credential: { id: "c" } as never },
        defaults: managed,
      }),
    ).toMatchObject({ provider: "local", id: "qwen3-vl", credential: null });

    expect(
      selectConfiguredModel({
        override: null,
        overrideCredential: null,
        main: { provider: "openrouter", modelId: "other", credential: { id: "c" } as never },
        defaults: { managedModel: managed.managedModel, managedOnly: false },
      }),
    ).toMatchObject({ provider: "openrouter", id: "other" });
  });

  it("ignores own role choices for managed-only accounts", async () => {
    const prisma = {
      spaceSettingOverride: { findUnique: vi.fn(async () => null) },
      userModelRoleChoice: {
        findMany: vi.fn(async () => [
          {
            role: "main",
            position: 0,
            provider: "openrouter",
            modelId: "other",
            thinkingLevel: null,
            credentialId: null,
          },
        ]),
      },
    } as unknown as PrismaClient;
    const role = await effectiveModelRole(prisma, { userId: "u", spaceId: "s" }, "main", {
      managedModel: { provider: "local", modelId: "qwen3-vl" },
      managedOnly: true,
    });
    expect(role.primary).toEqual({ provider: "local", modelId: "qwen3-vl" });
    expect(role.primarySource).toBe("deployment");
  });
});
