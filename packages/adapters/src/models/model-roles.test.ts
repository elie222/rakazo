import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeploymentModelDefaults, MemberMainModel } from "./model-roles.js";
import {
  deploymentModelRole,
  effectiveApprovalModel,
  effectiveModelRole,
  resolveMemberMainModel,
  selectConfiguredModel,
} from "./model-roles.js";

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
    const client = (connected: string[], backups: RoleRow[] = []) => {
      const credentials = connected.map((provider) => credential(provider, null));
      return {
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
            credentials.filter((row) => !where.provider || where.provider === row.provider),
          ),
          findFirst: vi.fn(async ({ where }: { where: { id?: string; provider?: string } }) => {
            const match = credentials.find(
              (row) =>
                (!where.id || row.id === where.id) &&
                (!where.provider || row.provider === where.provider),
            );
            return match ? { ...match, userPreferences: [] } : null;
          }),
        },
        secret: {
          findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            ciphertext: where.id,
          })),
        },
      } as unknown as PrismaClient;
    };
    const deps = (connected: string[], backups?: RoleRow[]) => ({
      prisma: client(connected, backups),
      secretStore: { load: async () => "fake-api-key" },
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

  it.each(["opencode", "opencode-go"] as const)(
    "uses %s decision model when %s is the main provider",
    async (provider) => {
      const row = credential(provider, null);
      const prisma = {
        ...roleClient([
          {
            role: "main",
            position: 0,
            provider,
            modelId: "claude-haiku-5-5",
            thinkingLevel: null,
          },
        ]),
        spaceMember: { findUnique: vi.fn(async () => null) },
        userModelPreference: { findMany: vi.fn(async () => []) },
        userModelCredential: {
          findMany: vi.fn(async ({ where }: { where: { provider?: string } }) =>
            !where.provider || where.provider === provider ? [row] : [],
          ),
          findFirst: vi.fn(async ({ where }: { where: { id?: string; provider?: string } }) =>
            (!where.id || where.id === row.id) &&
            (!where.provider || where.provider === row.provider)
              ? { ...row, userPreferences: [] }
              : null,
          ),
        },
        secret: {
          findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            ciphertext: where.id,
          })),
        },
      } as unknown as PrismaClient;

      await expect(
        effectiveApprovalModel(
          { prisma, secretStore: { load: async () => "fake-api-key" } },
          scope,
          {
            env: {},
          },
        ),
      ).resolves.toEqual({
        primary: { provider, modelId: "jev-1.16", credentialId: `credential-${provider}` },
        backups: [],
        primarySource: "member",
      });
    },
  );

  it("falls back to a connected decision host when no main review model applies, skips broken hosts, and respects the allowlist", async () => {
    const makeDeps = (
      rows: RoleRow[],
      connected: string[],
      brokenSecrets: ReadonlySet<string> = new Set(),
    ) => {
      const credentials = connected.map((provider) => credential(provider, null));
      return {
        prisma: {
          ...roleClient(rows),
          spaceMember: { findUnique: vi.fn(async () => null) },
          userModelPreference: { findMany: vi.fn(async () => []) },
          userModelCredential: {
            findMany: vi.fn(async ({ where }: { where: { provider?: string } }) =>
              credentials.filter((row) => !where.provider || where.provider === row.provider),
            ),
            findFirst: vi.fn(async ({ where }: { where: { id?: string; provider?: string } }) => {
              const match = credentials.find(
                (row) =>
                  (!where.id || row.id === where.id) &&
                  (!where.provider || row.provider === where.provider),
              );
              return match ? { ...match, userPreferences: [] } : null;
            }),
          },
          secret: {
            findFirst: vi.fn(async ({ where }: { where: { id: string } }) => ({
              id: where.id,
              ciphertext: where.id,
            })),
          },
        } as unknown as PrismaClient,
        secretStore: {
          load: async (ciphertext: string) => {
            if (brokenSecrets.has(ciphertext)) throw new Error("Unreadable secret");
            return "fake-api-key";
          },
        },
      };
    };

    // No main model chosen, OpenCode Zen connected.
    await expect(
      effectiveApprovalModel(makeDeps([], ["opencode"]), scope, { env: {} }),
    ).resolves.toEqual({
      primary: { provider: "opencode", modelId: "jev-1.16", credentialId: "credential-opencode" },
      backups: [],
      primarySource: "member",
    });

    // Main model on a provider without a review model, OpenCode Zen also connected.
    await expect(
      effectiveApprovalModel(
        makeDeps(
          [
            {
              role: "main",
              position: 0,
              provider: "google",
              modelId: "gemini-4-hydrogen",
              thinkingLevel: null,
            },
          ],
          ["google", "opencode"],
        ),
        scope,
        { env: {} },
      ),
    ).resolves.toEqual({
      primary: { provider: "opencode", modelId: "jev-1.16", credentialId: "credential-opencode" },
      backups: [],
      primarySource: "member",
    });

    // An unreadable earlier decision host is skipped in favor of a working one.
    await expect(
      effectiveApprovalModel(
        makeDeps([], ["opencode-go", "opencode"], new Set(["secret-opencode-go"])),
        scope,
        { env: {} },
      ),
    ).resolves.toEqual({
      primary: { provider: "opencode", modelId: "jev-1.16", credentialId: "credential-opencode" },
      backups: [],
      primarySource: "member",
    });

    // Disallowed decision host is skipped.
    vi.stubEnv("RAKAZO_MODEL_PROVIDER_ALLOWLIST", "google");
    try {
      await expect(
        effectiveApprovalModel(makeDeps([], ["opencode"]), scope, { env: {} }),
      ).resolves.toMatchObject({ primarySource: "deployment" });
    } finally {
      vi.unstubAllEnvs();
    }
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
