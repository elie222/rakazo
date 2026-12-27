import { NO_SPACE_POLICY } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { saveSpacePolicy } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeploymentModelDefaults, MemberMainModel } from "./model-roles.js";
import {
  assertInboundBotModel,
  assertInboundDisconnect,
  assertInheritedInboundModel,
  assertUnlockedInboundModels,
  deploymentModelRole,
  effectiveApprovalModel,
  effectiveModelRole,
  inboundRoutineModelRefusal,
  requireConfiguredModel,
  resolveMemberMainModel,
  selectConfiguredModel,
} from "./model-roles.js";
import { UnavailableModelForAuthError } from "./model-selection.js";

type SelectionInput = Parameters<typeof selectConfiguredModel>[0];

function credential(provider: string, defaultModel: string | null) {
  return {
    id: `credential-${provider}`,
    userId: "user-1",
    provider,
    label: provider,
    secretId: `secret-${provider}`,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    defaultModel,
    thinkingLevel: null,
  };
}

const scope = { userId: "user-1", spaceId: "space-1" };
const spaceCredential = credential("space-provider", "space-model");
const overrideCredential = credential("bot-provider", "stored-model");
const bot = { modelProvider: "bot-provider", modelId: "bot-model", thinkingLevel: "high" };
const main: MemberMainModel = {
  provider: "space-provider",
  modelId: "space-model",
  credential: spaceCredential,
};
const deploymentDefaults: DeploymentModelDefaults = {
  settings: { defaultModelProvider: "settings-provider", defaultModelId: "settings-model" },
  deployment: { provider: "deployment-provider", model: "deployment-model" },
};
const defaults: SelectionInput = {
  override: null,
  overrideCredential: null,
  main,
  defaults: deploymentDefaults,
};

type RoleRow = {
  role: string;
  position: number;
  provider: string;
  modelId: string;
  thinkingLevel: string | null;
};
function roleClient(rows: RoleRow[]) {
  return {
    spaceSettingOverride: { findUnique: vi.fn(async () => null) },
    userModelRoleChoice: {
      findMany: vi.fn(async ({ where }: { where: { role: string } }) =>
        rows.filter((row) => row.role === where.role),
      ),
    },
  } as unknown as PrismaClient;
}

it.skipIf(process.platform !== "linux")(
  "refuses to remove a Space lock that keeps another member’s inbound routine on a regular model",
  async () => {
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
    let locked = true;
    const rows = [
      {
        subscriptions: [{ kind: "webhook" }],
        userId: "member",
        modelProvider: null,
        bot: { modelProvider: null },
      },
    ];
    const tx = {
      $queryRaw: async () => [],
      spaceMember: { findUnique: async () => ({ role: "owner" }) },
      spacePolicy: {
        findUnique: async () =>
          locked
            ? {
                modelProvider: "regular",
                modelId: "shared",
                membersCreateBots: true,
                restrictTools: false,
              }
            : null,
        deleteMany: async () => {
          locked = false;
        },
      },
      routine: { findMany: async () => rows },
      spaceSettingOverride: { findUnique: async () => null },
      userModelRoleChoice: {
        findMany: async () => [
          { role: "main", provider: "antigravity-cli", modelId: "chosen", position: 0 },
        ],
      },
      space: { findUnique: async () => null },
      user: { findUnique: async () => null },
      auditEvent: { createMany: async () => ({ count: 1 }) },
    };
    const prisma = {
      $transaction: async (work: (db: typeof tx) => Promise<void>) => work(tx),
    } as unknown as PrismaClient;
    try {
      await expect(
        saveSpacePolicy(prisma, scope, NO_SPACE_POLICY, (tx, id) =>
          assertUnlockedInboundModels(tx, id, { load: vi.fn() }),
        ),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      locked = true;
      rows.length = 0;
      await expect(
        saveSpacePolicy(prisma, scope, NO_SPACE_POLICY, (tx, id) =>
          assertUnlockedInboundModels(tx, id, { load: vi.fn() }),
        ),
      ).resolves.toEqual(NO_SPACE_POLICY);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "checks active inbound followers when setting or clearing a bot pin",
  async () => {
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
    const personal = "antigravity-cli";
    const target = { botId: "bot", spaceId: scope.spaceId };
    let following = true;
    let privateChat = false;
    const subscriptions = [{ kind: "chat" }];
    const appFilter = { subscriptions: { array_contains: [{ kind: "app" }] } };
    const connected = new Set([scope.userId]);
    const owner = "member";
    const organization = vi.fn().mockResolvedValue(null);
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      routine: {
        findMany: vi.fn(async () =>
          following
            ? [
                {
                  userId: owner,
                  subscriptions,
                  modelProvider: null,
                  bot: {
                    userId: scope.userId,
                    conversationMode: privateChat ? "private" : "shared",
                    modelProvider: null,
                  },
                },
              ]
            : [],
        ),
        findFirst: vi.fn(async () => ({ id: "active" })),
      },
      userModelCredential: {
        findMany: async ({ where }: { where: { userId: string } }) =>
          connected.has(where.userId) ? [{ provider: "other" }] : [],
      },
      spacePolicy: { findUnique: async () => null },
      spaceMember: { findUnique: organization },
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
      userModelRoleChoice: {
        findMany: async ({ where }: { where: { userId: string } }) => [
          {
            role: "main",
            provider: where.userId === owner ? personal : "other",
            modelId: "chosen",
            position: 0,
          },
        ],
      },
    } as unknown as PrismaClient;
    try {
      await expect(assertInboundBotModel(tx, target, undefined)).resolves.toBeUndefined();
      subscriptions.push({ kind: "app" });
      await expect(assertInboundBotModel(tx, target, personal)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(tx.routine.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ OR: expect.arrayContaining([appFilter]) }),
          select: expect.objectContaining({ subscriptions: true }),
        }),
      );
      subscriptions.pop();
      subscriptions.push({ kind: "event" });
      await expect(assertInboundBotModel(tx, target, personal)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      subscriptions.pop();
      privateChat = true;
      await expect(assertInboundBotModel(tx, target, undefined)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      // Another member's bot setting cannot supply this owner's connection.
      expect(await inboundRoutineModelRefusal(tx, scope, "other")).toBeUndefined();
      await expect(assertInboundBotModel(tx, target, "other")).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      connected.add(owner);
      await expect(assertInboundBotModel(tx, target, "other")).resolves.toBeUndefined();
      expect(await inboundRoutineModelRefusal(tx, scope, "other")).toBeUndefined();
      await expect(assertInboundBotModel(tx, target, personal)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      await expect(assertInboundBotModel(tx, target, null)).rejects.toThrow(
        "Choose a different model",
      );
      const member = { ...scope, userId: owner };
      await expect(assertInheritedInboundModel(tx, member)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(tx.routine.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: owner,
            OR: expect.arrayContaining([appFilter]),
          }),
        }),
      );
      organization.mockResolvedValue({
        organizationModelConnectionId: "shared",
        organizationModelProvider: "other",
        organizationModelId: "shared",
      });
      await expect(assertInboundBotModel(tx, target, null)).resolves.toBeUndefined();
      await expect(assertInheritedInboundModel(tx, member)).resolves.toBeUndefined();
      following = false;
      await expect(assertInboundBotModel(tx, target, personal)).resolves.toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

describe("configured model selection", () => {
  it.each<{
    name: string;
    input: Partial<SelectionInput>;
    expected: ReturnType<typeof selectConfiguredModel>;
  }>([
    {
      name: "uses the bot's model with its own credential",
      input: {
        override: { ...bot, modelCredentialId: overrideCredential.id },
        overrideCredential,
      },
      expected: {
        provider: "bot-provider",
        id: "bot-model",
        credential: overrideCredential,
        fixedPersonalConnection: true,
        thinkingLevel: "high",
      },
    },
    {
      name: "drops override thinking when its provider has no credential",
      input: { override: bot },
      expected: {
        provider: "space-provider",
        id: "space-model",
        credential: spaceCredential,
        thinkingLevel: null,
      },
    },
    {
      name: "keeps bot thinking with the main model",
      input: { override: { modelProvider: null, modelId: null, thinkingLevel: "high" } },
      expected: {
        provider: "space-provider",
        id: "space-model",
        credential: spaceCredential,
        thinkingLevel: "high",
      },
    },
    {
      name: "does not select an incomplete or sentinel bot override",
      input: {
        override: { ...bot, modelId: "null", modelCredentialId: spaceCredential.id },
        overrideCredential,
        main: { ...main, credentialId: spaceCredential.id },
      },
      expected: {
        provider: "space-provider",
        id: "space-model",
        credential: spaceCredential,
        connectionId: spaceCredential.id,
        thinkingLevel: "high",
      },
    },
    {
      name: "uses the owner's saved default before the environment's",
      input: { main: null },
      expected: {
        provider: "settings-provider",
        id: "settings-model",
        credential: null,
        thinkingLevel: null,
      },
    },
    {
      name: "uses the environment's model when nothing is saved",
      input: { main: null, defaults: { ...deploymentDefaults, settings: null } },
      expected: {
        provider: "deployment-provider",
        id: "deployment-model",
        credential: null,
        thinkingLevel: null,
      },
    },
    {
      name: "leaves missing configuration for the caller's runtime fallback or failure path",
      input: { main: null, defaults: {} },
      expected: { provider: undefined, id: null, credential: null, thinkingLevel: null },
    },
    {
      name: "falls back to the deployment when the main model's connection is gone",
      input: { main: { ...main, credential: null } },
      expected: {
        provider: "settings-provider",
        id: "settings-model",
        credential: null,
        thinkingLevel: null,
      },
    },
    {
      name: "runs a deployment-managed main model on the funded provider",
      input: {
        main: { provider: "deployment-provider", modelId: "managed-model", credential: null },
        hostedProvider: "deployment-provider",
      },
      expected: {
        provider: "deployment-provider",
        id: "managed-model",
        credential: null,
        thinkingLevel: null,
      },
    },
    {
      name: "applies the main model's own thinking level",
      input: { main: { ...main, thinkingLevel: "low" } },
      expected: {
        provider: "space-provider",
        id: "space-model",
        credential: spaceCredential,
        thinkingLevel: "low",
      },
    },
    {
      name: "bot thinking beats the main model's level",
      input: {
        override: { modelProvider: null, modelId: null, thinkingLevel: "high" },
        main: { ...main, thinkingLevel: "low" },
      },
      expected: {
        provider: "space-provider",
        id: "space-model",
        credential: spaceCredential,
        thinkingLevel: "high",
      },
    },
    {
      name: "does not leak the main model's level onto a different override model",
      input: {
        override: { modelProvider: "bot-provider", modelId: "other-model", thinkingLevel: null },
        overrideCredential,
        main: { ...main, thinkingLevel: "xhigh" },
      },
      expected: {
        provider: "bot-provider",
        id: "other-model",
        credential: overrideCredential,
        thinkingLevel: null,
      },
    },
    {
      name: "inherits the main model's level when the override names that model",
      input: {
        override: { modelProvider: "space-provider", modelId: "space-model", thinkingLevel: null },
        overrideCredential: spaceCredential,
        main: { ...main, thinkingLevel: "xhigh" },
      },
      expected: {
        provider: "space-provider",
        id: "space-model",
        credential: spaceCredential,
        thinkingLevel: "xhigh",
      },
    },
  ])("$name", ({ input, expected }) => {
    expect(selectConfiguredModel({ ...defaults, ...input })).toEqual(expected);
  });
});

describe("model roles", () => {
  it("derives each purpose's deployment default in the shape of a member's choices", () => {
    expect(deploymentModelRole("main", deploymentDefaults)).toEqual({
      primary: { provider: "settings-provider", modelId: "settings-model" },
      backups: [],
    });
    expect(
      deploymentModelRole("approval", {
        env: { RAKAZO_AUTO_REVIEW_PROVIDER: "local-provider", RAKAZO_AUTO_REVIEW_MODEL: "judge" },
      }),
    ).toEqual({ primary: { provider: "local-provider", modelId: "judge" }, backups: [] });
  });

  it("uses the deployment's defaults for a member who chose nothing", async () => {
    await expect(
      effectiveModelRole(roleClient([]), scope, "main", deploymentDefaults),
    ).resolves.toEqual({
      primary: { provider: "settings-provider", modelId: "settings-model" },
      backups: [],
      primarySource: "deployment",
    });
    await expect(effectiveModelRole(roleClient([]), scope, "main", {})).resolves.toEqual({
      primary: null,
      backups: [],
      primarySource: null,
    });
  });

  it("checks actions with the main provider's small model only when the deployment's reviewer cannot run", async () => {
    const client = (connected: string[], backups: RoleRow[] = []) =>
      ({
        ...roleClient([
          {
            role: "main",
            position: 0,
            provider: "openai-codex",
            modelId: "gpt-6.2-sol",
            thinkingLevel: "high",
          },
          ...backups,
        ]),
        spaceMember: { findUnique: vi.fn(async () => null) },
        userModelPreference: { findMany: vi.fn(async () => []) },
        userModelCredential: {
          findMany: vi.fn(async ({ where }: { where: { provider?: string } }) =>
            connected
              .filter((provider) => !where.provider || where.provider === provider)
              .map((provider) => credential(provider, null)),
          ),
        },
      }) as unknown as PrismaClient;
    const deps = (connected: string[], backups?: RoleRow[]) => ({
      prisma: client(connected, backups),
      secretStore: { load: async () => "" },
    });
    await expect(
      effectiveApprovalModel(deps(["openai-codex"]), scope, { env: {} }),
    ).resolves.toEqual({
      primary: {
        provider: "openai-codex",
        modelId: "gpt-6-luna",
        credentialId: "credential-openai-codex",
      },
      backups: [],
      primarySource: "member",
    });
    // The member's own fallbacks stay behind it.
    const backup = { provider: "b", modelId: "n", thinkingLevel: null };
    await expect(
      effectiveApprovalModel(
        deps(["openai-codex"], [{ role: "approval", position: 1, ...backup }]),
        scope,
        { env: {} },
      ),
    ).resolves.toMatchObject({
      primary: { modelId: "gpt-6-luna" },
      backups: [{ provider: "b", modelId: "n" }],
    });
    // The member's own key runs the deployment's reviewer.
    await expect(
      effectiveApprovalModel(deps(["openai-codex", "openrouter"]), scope, { env: {} }),
    ).resolves.toMatchObject({ primary: { provider: "openrouter" }, primarySource: "deployment" });
  });

  it("uses the member's own ordered list, with their effort", async () => {
    const prisma = roleClient([
      { role: "main", position: 0, provider: "a", modelId: "m", thinkingLevel: "high" },
      { role: "main", position: 1, provider: "b", modelId: "n", thinkingLevel: null },
      { role: "approval", position: 0, provider: "c", modelId: "o", thinkingLevel: null },
    ]);
    await expect(effectiveModelRole(prisma, scope, "main", deploymentDefaults)).resolves.toEqual({
      primary: { provider: "a", modelId: "m", thinkingLevel: "high" },
      backups: [{ provider: "b", modelId: "n" }],
      primarySource: "member",
    });
  });

  it("follows the account's list unless the Space keeps its own", async () => {
    const account = { role: "main", position: 0, provider: "a", modelId: "account" };
    const own = { role: "main", position: 0, provider: "b", modelId: "space-own" };
    const client = (overridden: boolean) =>
      ({
        spaceSettingOverride: {
          findUnique: vi.fn(async () => (overridden ? { setting: "models" } : null)),
        },
        userModelRoleChoice: { findMany: vi.fn(async () => [{ ...account, userId: "user-1" }]) },
        spaceModelRoleChoice: {
          findMany: vi.fn(async ({ where }: { where: { spaceId: string } }) =>
            where.spaceId === scope.spaceId ? [{ ...own, ...scope }] : [],
          ),
        },
      }) as unknown as PrismaClient;

    await expect(
      effectiveModelRole(client(false), scope, "main", deploymentDefaults),
    ).resolves.toMatchObject({ primary: { modelId: "account" }, primarySource: "member" });
    await expect(
      effectiveModelRole(client(true), scope, "main", deploymentDefaults),
    ).resolves.toMatchObject({ primary: { modelId: "space-own" }, primarySource: "member" });
    // Asking for the account copy reads it even where the Space overrides.
    await expect(
      effectiveModelRole(client(true), scope, "main", deploymentDefaults, "account"),
    ).resolves.toMatchObject({ primary: { modelId: "account" }, primarySource: "member" });
  });

  it("keeps the member's fallbacks behind the deployment's model", async () => {
    const prisma = roleClient([
      { role: "main", position: 1, provider: "b", modelId: "n", thinkingLevel: null },
    ]);
    await expect(effectiveModelRole(prisma, scope, "main", deploymentDefaults)).resolves.toEqual({
      primary: { provider: "settings-provider", modelId: "settings-model" },
      backups: [{ provider: "b", modelId: "n" }],
      primarySource: "deployment",
    });
  });

  it("serves a compatible main model from the connection that enables it", async () => {
    // Connection A is the provider's default; the main model is enabled only on B.
    const connectionA = { ...credential("openai-compatible", "model-a"), id: "a", secretId: "a" };
    const connectionB = { ...credential("openai-compatible", null), id: "b", secretId: "b" };
    const secrets: Record<string, string> = {
      a: JSON.stringify({
        kind: "openai_compatible",
        baseUrl: "https://a.example/v1",
        enabledModelIds: ["model-a"],
      }),
      b: JSON.stringify({
        kind: "openai_compatible",
        baseUrl: "https://b.example/v1",
        enabledModelIds: ["model-b"],
      }),
    };
    const preferences = [
      {
        id: "preference-a",
        credential: connectionA,
        modelId: "model-a",
        thinkingLevel: null,
        updatedAt: new Date(0),
      },
    ];
    const prisma = {
      ...roleClient([
        {
          role: "main",
          position: 0,
          provider: "openai-compatible",
          modelId: "model-b",
          thinkingLevel: null,
        },
      ]),
      spaceMember: { findUnique: vi.fn(async () => null) },
      userModelPreference: { findMany: vi.fn(async () => preferences) },
      userModelCredential: { findMany: vi.fn(async () => [connectionA, connectionB]) },
      secret: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          ciphertext: secrets[where.id],
        })),
      },
    } as unknown as PrismaClient;

    const resolved = await resolveMemberMainModel(
      { prisma, secretStore: { load: async (plaintext: string) => plaintext } },
      scope,
    );

    expect(resolved).toMatchObject({ provider: "openai-compatible", modelId: "model-b" });
    expect(resolved?.credential?.id).toBe("b");
  });
});

afterEach(() => vi.unstubAllEnvs());
it("falls back from an unapproved bot override even on an approved provider", () => {
  vi.stubEnv(
    "MODEL_CREDIT_OFFERINGS",
    JSON.stringify({
      defaultOfferingId: "approved",
      offerings: [
        {
          id: "approved",
          connectionId: "operator",
          provider: "bot-provider",
          modelId: "approved-model",
          price: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    }),
  );
  expect(
    selectConfiguredModel({ ...defaults, override: bot, hostedProvider: "bot-provider" }),
  ).toMatchObject({ provider: main.provider, id: main.modelId, credential: main.credential });
  expect(
    selectConfiguredModel({
      ...defaults,
      override: { ...bot, modelId: "approved-model" },
      hostedProvider: "bot-provider",
    }),
  ).toMatchObject({ provider: "bot-provider", id: "approved-model", credential: null });
});

it.each([undefined, "personal", "credits"])(
  "falls back only for an unpinned legacy main choice (pin=%s)",
  (pin) => {
    vi.stubEnv(
      "MODEL_CREDIT_OFFERINGS",
      JSON.stringify({
        defaultOfferingId: "approved",
        offerings: [
          {
            id: "approved",
            connectionId: "operator",
            provider: "deployment-provider",
            modelId: "deployment-model",
            price: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      }),
    );
    const selected = selectConfiguredModel({
      ...defaults,
      main: {
        ...main,
        credential: null,
        ...(pin === "personal"
          ? { credentialId: "removed-personal" }
          : pin === "credits"
            ? { creditOfferingId: "withdrawn-offering" }
            : {}),
      },
      hostedProvider: "deployment-provider",
      defaults: { settings: null, deployment: deploymentDefaults.deployment },
    });
    expect(selected).toMatchObject(
      pin
        ? { provider: main.provider, id: main.modelId }
        : { provider: "deployment-provider", id: "deployment-model" },
    );
    if (pin)
      expect(selected.connectionId).toBe(
        pin === "personal" ? "removed-personal" : "credits:withdrawn-offering",
      );
  },
);

it("uses the approved default when owner settings name an unapproved model", () => {
  const entry = {
    id: "default-offering",
    connectionId: "operator-connection",
    provider: "approved-provider",
    modelId: "approved-model",
    price: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
  const env = {
    MODEL_CREDIT_OFFERINGS: JSON.stringify({ defaultOfferingId: entry.id, offerings: [entry] }),
  };
  expect(deploymentModelRole("main", { ...deploymentDefaults, env }).primary).toEqual({
    provider: entry.provider,
    modelId: entry.modelId,
  });
  expect(
    deploymentModelRole("main", {
      ...deploymentDefaults,
      env: { MODEL_CREDIT_OFFERINGS: JSON.stringify({ defaultOfferingId: null, offerings: [] }) },
    }).primary,
  ).toBeNull();
  expect(
    deploymentModelRole("main", {
      settings: { defaultModelProvider: entry.provider, defaultModelId: entry.modelId },
      env,
    }).primary,
  ).toEqual({ provider: entry.provider, modelId: entry.modelId });
});

describe("an admin's default for everyone", () => {
  const saved = {
    deploymentModelProvider: "anthropic",
    deploymentModelId: "claude-sonnet-5",
    deploymentModelCredentialCipher: "sealed-admin-key",
    modelCreditsEnabled: false,
  };
  const deployment = { provider: "openrouter", model: "anthropic/claude-haiku-5.5" };
  afterEach(() => vi.unstubAllEnvs());

  it("replaces the environment's model", () => {
    expect(deploymentModelRole("main", { settings: saved, deployment }).primary).toEqual({
      provider: "anthropic",
      modelId: "claude-sonnet-5",
    });
  });

  it("leaves the environment's model in charge on a credits deployment", () => {
    expect(
      deploymentModelRole("main", {
        settings: { ...saved, modelCreditsEnabled: true },
        deployment,
      }).primary,
    ).toEqual({ provider: "openrouter", modelId: "anthropic/claude-haiku-5.5" });
  });

  it("falls back to the environment if an update removes the saved model", () => {
    expect(
      deploymentModelRole("main", {
        settings: { ...saved, deploymentModelId: "example-retired-model" },
        deployment,
      }).primary,
    ).toEqual({ provider: "openrouter", modelId: "anthropic/claude-haiku-5.5" });
  });

  it("leaves the environment's model in charge once the allowlist refuses its provider", () => {
    vi.stubEnv("RAKAZO_MODEL_PROVIDER_ALLOWLIST", "openrouter");
    expect(deploymentModelRole("main", { settings: saved, deployment }).primary).toEqual({
      provider: "openrouter",
      modelId: "anthropic/claude-haiku-5.5",
    });
  });
});

it("runs an own-key plan's credit on the cheapest offering, and on the deployment's model without offerings", () => {
  const offering = (id: string, input: number, output: number) => ({
    id,
    connectionId: "operator-connection",
    provider: "approved-provider",
    modelId: `${id}-model`,
    price: { input, output, cacheRead: 0, cacheWrite: 0 },
  });
  const env = {
    MODEL_CREDIT_OFFERINGS: JSON.stringify({
      defaultOfferingId: "frontier",
      offerings: [offering("frontier", 5, 25), offering("small", 0.5, 2), offering("mid", 1, 4)],
    }),
  };
  expect(deploymentModelRole("main", { ...deploymentDefaults, env }).primary).toEqual({
    provider: "approved-provider",
    modelId: "frontier-model",
  });
  expect(
    deploymentModelRole("main", { ...deploymentDefaults, env, unspentCreditGrant: true }).primary,
  ).toEqual({ provider: "approved-provider", modelId: "small-model" });
  expect(
    deploymentModelRole("main", { ...deploymentDefaults, env: {}, unspentCreditGrant: true }),
  ).toEqual(deploymentModelRole("main", { ...deploymentDefaults, env: {} }));
});

it("skips a cheaper offering whose provider the deployment does not allow", () => {
  vi.stubEnv("RAKAZO_MODEL_PROVIDER_ALLOWLIST", "allowed-provider");
  const offering = (id: string, provider: string, price: number) => ({
    id,
    connectionId: "operator-connection",
    provider,
    modelId: `${id}-model`,
    price: { input: price, output: price, cacheRead: 0, cacheWrite: 0 },
  });
  const env = {
    MODEL_CREDIT_OFFERINGS: JSON.stringify({
      defaultOfferingId: "frontier",
      offerings: [
        offering("frontier", "allowed-provider", 5),
        offering("mid", "allowed-provider", 1),
        offering("blocked", "blocked-provider", 0.1),
      ],
    }),
  };
  expect(
    deploymentModelRole("main", { ...deploymentDefaults, env, unspentCreditGrant: true }).primary,
  ).toEqual({ provider: "allowed-provider", modelId: "mid-model" });
});

it.skipIf(process.platform !== "linux")(
  "refuses an inherited CLI main model when the last profile stops offering it",
  async () => {
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
    const provider = "antigravity-cli";
    const modelId = "chosen";
    const profile = credential(provider, null);
    const enabledModelIds = [modelId];
    const prisma = {
      ...roleClient([{ role: "main", position: 0, provider, modelId, thinkingLevel: null }]),
      spaceMember: { findUnique: async () => null },
      userModelPreference: { findMany: async () => [] },
      userModelCredential: { findMany: async () => [profile] },
      secret: {
        findFirst: async () => ({
          id: profile.secretId,
          ciphertext: JSON.stringify({ kind: "cli", profileId: "fixture", enabledModelIds }),
        }),
      },
    } as unknown as PrismaClient;
    const resolve = () =>
      resolveMemberMainModel({ prisma, secretStore: { load: async (value) => value } }, scope);

    expect(selectConfiguredModel({ ...defaults, main: await resolve() })).toMatchObject({
      provider,
      id: modelId,
      credential: { id: profile.id },
      fixedPersonalConnection: true,
    });
    enabledModelIds.pop();
    const unavailable = await resolve();
    expect(unavailable).toMatchObject({ provider, modelId, credential: null });
    expect(selectConfiguredModel({ ...defaults, main: unavailable })).toMatchObject({
      provider: undefined,
      id: null,
      credential: null,
    });
    expect(() => requireConfiguredModel({ ...defaults, main: unavailable })).toThrow(
      UnavailableModelForAuthError,
    );
    expect(
      selectConfiguredModel({ ...defaults, main: unavailable, override: bot, overrideCredential }),
    ).toMatchObject({ id: bot.modelId, credential: overrideCredential });
  },
);

it.skipIf(process.platform !== "linux")(
  "checks each unlocked routine pin against its owner's connections",
  async () => {
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
    const provider = "scripted";
    const rows = ["member", "other"].map((userId) => ({
      userId,
      subscriptions: [{ kind: "webhook" }],
      modelProvider: provider,
      modelId: "scripted",
      bot: {},
    }));
    const findMany = vi.fn(async ({ where }: { where: { userId: string } }) =>
      where.userId === "member" ? [{ ...credential(provider, "scripted"), userId: "member" }] : [],
    );
    const tx = {
      $queryRaw: async () => [],
      routine: { findMany: async () => rows },
      spacePolicy: { findUnique: async () => null },
      spaceMember: {
        findUnique: async () => ({
          organizationModelConnectionId: "fixture",
          organizationModelProvider: provider,
          organizationModelId: "other",
        }),
      },
      userModelPreference: { findMany: async () => [] },
      userModelCredential: { findMany, findFirst: async () => null },
      space: { findFirst: async () => ({ organization: { modelCredits: { mode: "credits" } } }) },
    } as unknown as PrismaClient;
    await expect(
      assertUnlockedInboundModels(tx, scope.spaceId, { load: vi.fn() }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ userId: "other" }) }),
    );
    const hosted = "openrouter";
    vi.stubEnv(
      "MODEL_CREDIT_OFFERINGS",
      JSON.stringify({
        defaultOfferingId: "default",
        offerings: [
          { id: "default", connectionId: "fixture", provider: hosted, modelId: "listed" },
        ],
      }),
    );
    const unlock = () =>
      assertUnlockedInboundModels(tx, scope.spaceId, { load: vi.fn() }, { hostedProvider: hosted });
    rows.splice(
      1,
      1,
      ...["listed", "unlisted"].map((modelId) => ({
        userId: "other",
        subscriptions: [{ kind: "webhook" }],
        modelProvider: hosted,
        modelId,
        bot: {},
      })),
    );
    await expect(unlock()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    rows.pop();
    await expect(unlock()).resolves.toBeUndefined();
  },
);

it("keeps deployment fallback for host-only CLI choices", () => {
  vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", undefined);
  const provider = "antigravity-cli";
  const override = { modelProvider: provider, modelId: "fixture", thinkingLevel: null };
  const missing = { provider, modelId: override.modelId, credential: null };
  expect(selectConfiguredModel({ ...defaults, main: missing })).toMatchObject({
    id: "settings-model",
  });
  expect(selectConfiguredModel({ ...defaults, override })).toMatchObject({ id: main.modelId });
  vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
  if (process.platform === "linux")
    expect(() => requireConfiguredModel({ ...defaults, override })).toThrow(
      UnavailableModelForAuthError,
    );
});

it.skipIf(process.platform !== "linux")(
  "checks every inbound pin against the default provider's credit offerings",
  async () => {
    const provider = "openrouter";
    const pins = ["listed", "unlisted"];
    const tx = {
      $queryRaw: async () => [],
      routine: {
        findMany: async () =>
          pins.map((modelId) => ({ ...scope, modelProvider: provider, modelId, bot: {} })),
      },
    } as unknown as PrismaClient;
    const disconnect = () => assertInboundDisconnect(tx, scope.userId, provider, true);
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
    vi.stubEnv(
      "MODEL_CREDIT_OFFERINGS",
      JSON.stringify({
        defaultOfferingId: "default",
        offerings: [{ id: "default", connectionId: "fixture", provider, modelId: "listed" }],
      }),
    );
    try {
      await expect(disconnect()).rejects.toMatchObject({ code: "BAD_REQUEST" });
      pins.pop();
      await expect(disconnect()).resolves.toBeUndefined();
      vi.stubEnv("MODEL_CREDIT_OFFERINGS", undefined);
      vi.stubEnv("PI_DEFAULT_PROVIDER", provider);
      await expect(disconnect()).resolves.toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
