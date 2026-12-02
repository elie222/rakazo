import type { AgentRunModel } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { aiRecipient } from "../../models/ai-consent.js";
import {
  computerSelection,
  restoreComputerModels,
} from "../../runtime/pi/tools/pi-runtime-computer-mode.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { runModelBackups, startRunModel } from "./run-model-start.js";

it("starts on the authorized organization key without hosted model access", async () => {
  const load = vi.fn(async () => "fixture-organization-key");
  const deps = {
    prisma: {
      organizationModelConnection: {
        findFirst: async () => ({ secretId: "fixture", ciphertext: "sealed" }),
      },
      spaceMember: {
        findUnique: async () => ({
          member: { role: "member", organization: { modelCredits: null, billing: null } },
        }),
      },
    },
    secretStore: { load },
    billingEnabled: true,
  } as unknown as ExecutorDeps;
  const run = { id: "run", userId: "user", spaceId: "space", modelPinned: false };
  const backups = runModelBackups(deps, run, {}, false, vi.fn(), true);
  const result = await startRunModel(
    deps,
    run,
    {
      provider: "openai",
      id: "fixture-model",
      credential: null,
      thinkingLevel: null,
      connectionId: "organization:shared",
    },
    undefined,
    backups,
    vi.fn(),
  );
  expect(result.start?.resolved).toMatchObject({
    apiKey: "fixture-organization-key",
    billing: "organization",
  });
  await expect(backups.load()).resolves.toEqual([]);
});

it("fails a removed organization selection before reading saved personal backups", async () => {
  const findPersonalChoices = vi
    .fn()
    .mockResolvedValue([{ provider: "openai", modelId: "fixture-backup", position: 1 }]);
  const deps = {
    prisma: {
      organizationModelConnection: { findFirst: async () => null },
      userModelRoleChoice: { findMany: findPersonalChoices },
      spaceSettingOverride: { findUnique: async () => null },
    },
    billingEnabled: false,
  } as unknown as ExecutorDeps;
  const run = { id: "run", userId: "user", spaceId: "space", modelPinned: false };
  const backups = runModelBackups(deps, run, {}, false, vi.fn(), true);
  const result = await startRunModel(
    deps,
    run,
    {
      provider: "openai",
      id: "fixture-model",
      credential: null,
      thinkingLevel: null,
      connectionId: "organization:removed",
    },
    undefined,
    backups,
    vi.fn(),
  );
  expect(result.failure?.message).toBe(
    "Choose an available organization model or switch to your saved model.",
  );
  expect(findPersonalChoices).not.toHaveBeenCalled();
});

it("refuses a revoked personal pin without opening the active Space key or reserving credits", async () => {
  const organizationLookup = vi.fn(async () => ({ secretId: "org", ciphertext: "org-sealed" }));
  const load = vi.fn(async () => "fixture-organization-key");
  const readBackups = vi.fn();
  const reserve = vi.fn();
  const deps = {
    prisma: {
      organizationModelConnection: { findFirst: organizationLookup },
      spaceMember: {
        findUnique: async () => ({
          member: {
            role: "member",
            organization: { modelCredits: null, billing: { status: "active" } },
          },
        }),
      },
      secret: { findFirst: vi.fn(async () => null) },
      userModelRoleChoice: { findMany: readBackups },
      modelCreditAccount: { updateMany: reserve },
    },
    secretStore: { load },
    billingEnabled: true,
  } as unknown as ExecutorDeps;
  const run = { id: "run", userId: "user", spaceId: "space", modelPinned: false };
  const model = { provider: "openai", id: "fixture-model", thinkingLevel: null };
  const createBackups = () => runModelBackups(deps, run, {}, false, vi.fn(), true);
  const pin = {
    id: "personal",
    provider: "openai",
    userId: "user",
    secretId: "revoked",
  } as NonNullable<Parameters<typeof startRunModel>[2]["credential"]>;
  const failed = await startRunModel(
    deps,
    run,
    { ...model, credential: pin, connectionId: pin.id },
    undefined,
    createBackups(),
    vi.fn(),
  );
  expect(failed.start).toBeUndefined();
  expect(failed.failure?.message).toBe("Connect that model provider again.");
  expect(organizationLookup).not.toHaveBeenCalled();
  expect(load).not.toHaveBeenCalled();
  expect(readBackups).not.toHaveBeenCalled();
  expect(reserve).not.toHaveBeenCalled();

  const inherited = await startRunModel(
    deps,
    run,
    { ...model, credential: null, connectionId: "organization:shared" },
    undefined,
    createBackups(),
    vi.fn(),
  );
  expect(inherited.start?.resolved).toMatchObject({
    apiKey: "fixture-organization-key",
    billing: "organization",
  });
  expect(organizationLookup).toHaveBeenCalledOnce();
  expect(reserve).not.toHaveBeenCalled();
});

it("leaves out a backup whose provider the member declined in the Space", async () => {
  const declined = aiRecipient({ provider: "openai", use: "model" })!;
  const deps = {
    prisma: {
      userModelRoleChoice: {
        findMany: async () => [
          { provider: "anthropic", modelId: "fixture-primary", position: 0 },
          { provider: "openai", modelId: "fixture-declined", position: 1 },
          { provider: "google", modelId: "fixture-kept", position: 2 },
        ],
      },
      spaceSettingOverride: { findUnique: async () => null },
      aiDataDecline: { findMany: async () => [{ recipientKey: declined.key }] },
      userModelPreference: { findMany: async () => [] },
      userModelCredential: { findMany: async () => [] },
    },
    billingEnabled: false,
  } as unknown as ExecutorDeps;
  const run = { id: "run", userId: "user", spaceId: "space", modelPinned: false };
  const backups = await runModelBackups(deps, run, {}, false, vi.fn()).load();
  expect(backups.map((choice) => choice.modelId)).toEqual(["fixture-kept"]);
});

it("does not start a named connection whose actual recipient the run user declined", async () => {
  const provider = "openai-compatible";
  const baseUrl = "https://selected.example.test/v1";
  const recipient = aiRecipient({ provider, use: "model", baseUrl })!;
  const readDeclines = vi.fn(async () => [{ recipientKey: recipient.key }]);
  const readBackups = vi.fn();
  const deps = {
    prisma: {
      aiDataDecline: { findMany: readDeclines },
      userModelRoleChoice: { findMany: readBackups },
      secret: {
        findFirst: async () => ({
          id: "named-secret",
          ciphertext: "fixture",
        }),
      },
    },
    secretStore: {
      load: async () => JSON.stringify({ kind: "openai_compatible", baseUrl }),
    },
    billingEnabled: false,
  } as unknown as ExecutorDeps;
  const run = { id: "run", userId: "user", spaceId: "space", modelPinned: false };
  const connection = {
    id: "named",
    userId: run.userId,
    provider,
    secretId: "named-secret",
  } as NonNullable<Parameters<typeof startRunModel>[2]["credential"]>;
  const result = await startRunModel(
    deps,
    run,
    {
      provider,
      id: "fixture-model",
      credential: connection,
      connectionId: connection.id,
      thinkingLevel: null,
    },
    undefined,
    runModelBackups(deps, run, {}, false, vi.fn(), true),
    vi.fn(),
  );
  expect(result.start).toBeUndefined();
  expect(result.failure?.message).toBe("Review AI data sharing for this model and try again.");
  expect(readDeclines).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ userId: run.userId, spaceId: run.spaceId }),
    }),
  );
  expect(readBackups).not.toHaveBeenCalled();
});

it.each(["main", "computer"] as const)(
  "honors declines made while a named %s model was checkpointed",
  async (role) => {
    const main: AgentRunModel = {
      provider: "openai-compatible",
      id: "fixture-main",
      connectionId: "named-main",
      baseUrl: "https://main.example.test/v1",
      apiKey: "fixture-main-key",
      thinkingLevel: null,
    };
    const computer: AgentRunModel = {
      provider: "openai-compatible",
      id: "fixture-computer",
      connectionId: "named-computer",
      baseUrl: "https://computer.example.test/v1",
      apiKey: "fixture-computer-key",
      thinkingLevel: null,
    };
    const checkpoint = {
      version: 1 as const,
      mode: "computer" as const,
      main: computerSelection(main),
      computer: computerSelection(computer),
    };
    const restored = await restoreComputerModels(
      {
        resolveFallbackModel: async (_provider, id, connectionId) =>
          [main, computer].find((model) => model.id === id && model.connectionId === connectionId)!,
      },
      checkpoint,
    );
    const recipient = aiRecipient({
      provider: restored[role].provider,
      use: "model",
      baseUrl: restored[role].baseUrl,
    })!;
    const readDeclines = vi.fn<() => Promise<{ recipientKey: string }[]>>().mockResolvedValue([]);
    const deps = {
      prisma: { aiDataDecline: { findMany: readDeclines } },
      billingEnabled: false,
    } as unknown as ExecutorDeps;
    const run = {
      id: "paused-turn",
      userId: "fixture-user",
      spaceId: "fixture-space",
      modelPinned: false,
    };
    const start = () =>
      startRunModel(
        deps,
        run,
        { ...restored.main, credential: null },
        restored,
        runModelBackups(deps, run, {}, false, vi.fn(), true),
        vi.fn(),
      );
    await expect(start()).resolves.toMatchObject({ start: { id: main.id } });
    readDeclines.mockResolvedValue([{ recipientKey: recipient.key }]);
    await expect(start()).resolves.toEqual({
      failure: {
        message: "Review AI data sharing for this model and try again.",
        accountFailure: false,
      },
    });
  },
);
