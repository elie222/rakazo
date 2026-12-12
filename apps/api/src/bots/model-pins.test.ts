import type { Actor } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { assertRoutineTriggers } from "../routines/routines.js";
import { assertNoDanglingModelPins, assertRoutineModel } from "./model-pins.js";

const actor = { userId: "user-fixture", spaceId: "space-fixture" } as Actor;
const savedAllowlist = process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST;

afterEach(() => {
  vi.unstubAllEnvs();
  if (savedAllowlist === undefined) delete process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST;
  else process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST = savedAllowlist;
});

it.each([false, true])(
  "checks a shared bot bound to the reconnecting login (archived: %s)",
  async (archived) => {
    const provider = "antigravity-cli";
    const login = "fixture-connection";
    const bot = vi.fn(async ({ where }) =>
      (!archived || where.archivedAt !== null) &&
      where.OR?.some(
        (choice: { modelCredentialId?: string; archivedAt?: null }) =>
          choice.modelCredentialId === login && (!archived || choice.archivedAt !== null),
      )
        ? [{ spaceId: actor.spaceId, name: "Shared", modelId: "old", modelCredentialId: login }]
        : [],
    );
    const empty = { findMany: async () => [] };
    const deps = {
      prisma: {
        bot: { findMany: bot },
        routine: empty,
        userModelRoleChoice: empty,
        spaceModelRoleChoice: empty,
      },
    } as unknown as RouterDeps;
    await expect(
      assertNoDanglingModelPins(
        deps,
        actor,
        { id: login, provider },
        { kind: "cli", profileId: "new", enabledModelIds: ["new"] },
        "new",
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(bot).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          modelProvider: provider,
          modelId: { notIn: ["new"] },
          OR: [
            { userId: actor.userId, archivedAt: null },
            {
              modelCredentialId: login,
              space: { memberships: { some: { userId: actor.userId } } },
            },
          ],
        },
      }),
    );
  },
);

it("allows reconnecting past a stale routine model but protects a working one", async () => {
  const provider = "antigravity-cli";
  const login = {
    id: "login",
    provider,
    userId: actor.userId,
    secretId: "login",
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const empty = { findMany: async () => [] };
  let offered = ["old"];
  const deps = {
    prisma: {
      bot: empty,
      userModelRoleChoice: empty,
      spaceModelRoleChoice: empty,
      routine: {
        findMany: async () => [{ spaceId: actor.spaceId, name: "Report", modelId: "absent" }],
      },
      userModelPreference: empty,
      userModelCredential: { findMany: async () => [login] },
      secret: {
        findFirst: async () => ({
          ciphertext: JSON.stringify({
            kind: "cli",
            profileId: "profile",
            enabledModelIds: offered,
          }),
        }),
      },
    },
    secrets: { load: async (value: string) => value },
  } as unknown as RouterDeps;
  const reconnect = () =>
    assertNoDanglingModelPins(
      deps,
      actor,
      login,
      { kind: "cli", profileId: "replacement", enabledModelIds: ["new"] },
      "new",
    );
  await expect(reconnect()).resolves.toBeUndefined();
  offered = ["absent"];
  await expect(reconnect()).rejects.toMatchObject({ code: "BAD_REQUEST" });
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

it("checks the inherited main model only for inbound triggers, respecting Space and bot overrides", async () => {
  const personal = "antigravity-cli";
  const trigger = { webhookEnabled: true };
  const main = (provider: string) => [{ position: 0, role: "main", provider, modelId: "sample" }];
  const policy = vi.fn().mockResolvedValue(null);
  const override = vi.fn().mockResolvedValue(null);
  const organization = vi.fn().mockResolvedValue(null);
  const credentials = vi.fn().mockResolvedValue([{ provider: "other" }]);
  const prisma = {
    spacePolicy: { findUnique: policy },
    spaceMember: { findUnique: organization },
    userModelCredential: { findMany: credentials },
    spaceSettingOverride: { findUnique: override },
    userModelRoleChoice: { findMany: async () => main(personal) },
    spaceModelRoleChoice: { findMany: async () => main("other") },
  } as unknown as RouterDeps["prisma"];
  const check = (provider: string | null, events: Parameters<typeof assertRoutineTriggers>[3]) =>
    assertRoutineTriggers(prisma, actor, provider, events);
  vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", undefined);
  await expect(check(personal, trigger)).resolves.toBeUndefined();
  vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
  if (process.platform !== "linux") return;
  policy.mockResolvedValue({ modelProvider: "locked", modelId: "model" });
  await expect(check(null, trigger)).resolves.toBeUndefined();
  await expect(check(personal, trigger)).resolves.toBeUndefined();
  policy.mockResolvedValue({ modelProvider: personal, modelId: "model" });
  await expect(check("other", trigger)).rejects.toThrow("Choose a different model");
  policy.mockResolvedValue(null);
  for (const events of [
    trigger,
    { githubEnabled: true },
    { emailSenders: "*" },
    { messageProvider: "chat" },
  ]) {
    await expect(check(null, events)).rejects.toThrow("Choose a different model");
    await expect(check("other", events)).resolves.toBeUndefined();
  }
  credentials.mockResolvedValueOnce([]);
  await expect(check("other", trigger)).rejects.toThrow("Choose a different model");
  await expect(check(null, {})).resolves.toBeUndefined();
  override.mockResolvedValue({ setting: "models" });
  await expect(check(null, trigger)).resolves.toBeUndefined();
  await expect(check(personal, trigger)).rejects.toThrow("Choose a different model");
  override.mockResolvedValue(null);
  organization.mockResolvedValue({
    organizationModelConnectionId: "connection",
    organizationModelProvider: "other",
    organizationModelId: "model",
  });
  await expect(check(null, trigger)).resolves.toBeUndefined();
});
