import type { Actor } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { assertRoutineModel } from "./model-pins.js";

const actor = { userId: "user-fixture", spaceId: "space-fixture" } as Actor;
const savedAllowlist = process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST;

afterEach(() => {
  if (savedAllowlist === undefined) delete process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST;
  else process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST = savedAllowlist;
});

describe("a routine's model pin", () => {
  it("refuses a provider the deployment allowlist leaves out, before reading credentials", async () => {
    process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST = "openrouter";
    const deps = {
      prisma: {
        userModelCredential: { findFirst: vi.fn() },
        secret: { findFirst: vi.fn() },
      },
      secrets: { load: vi.fn() },
    } as unknown as RouterDeps;
    await expect(
      assertRoutineModel(
        deps,
        actor,
        { modelProvider: "anthropic", modelId: "claude-haiku-5-5" },
        {} as never,
      ),
    ).rejects.toThrow("This model provider is not allowed on this server.");
    expect(deps.prisma.userModelCredential.findFirst).not.toHaveBeenCalled();
  });

  it("validates the server CLI catalog without a personal key and enforces access and Space policy", async () => {
    const provider = "claude-code";
    const modelId = "fixture-cli";
    const deps = {
      env: { deploymentModelConfigured: true, defaultProvider: provider, defaultModel: modelId },
      prisma: {
        spacePolicy: { findUnique: vi.fn(async () => null) },
        user: { count: vi.fn(async () => 1) },
      },
      billing: { modelCreditsEnabled: false },
      personalCli: { hostEligible: () => false },
    };
    const check = (id = modelId) =>
      assertRoutineModel(
        deps as unknown as RouterDeps,
        actor,
        { modelProvider: provider, modelId: id },
        {} as never,
      );
    await expect(check()).resolves.toBeUndefined();
    await expect(check("missing")).rejects.toThrow(/offered/);
    deps.billing.modelCreditsEnabled = true;
    await expect(check()).rejects.toThrow(/bill for model usage/);
    deps.billing.modelCreditsEnabled = false;
    deps.prisma.user.count.mockResolvedValueOnce(2);
    await expect(check()).rejects.toThrow(/one account/);
    deps.prisma.spacePolicy.findUnique.mockResolvedValueOnce({
      modelProvider: "example",
      modelId: "locked",
    } as never);
    await expect(check()).rejects.toMatchObject({ name: "ModelLockedError" });
  });

  it("leaves a routine without its own pin alone", async () => {
    process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST = "openrouter";
    const deps = {
      prisma: {},
      secrets: {},
    } as unknown as RouterDeps;
    await expect(
      assertRoutineModel(deps, actor, { modelProvider: null, modelId: null }, {} as never),
    ).resolves.toBeUndefined();
  });
});
