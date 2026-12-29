import { aiRecipient } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { AI_DISCLOSURE_VERSION } from "@rakazo/contracts";
import type * as Database from "@rakazo/db";
import { fundableSpeechMicros } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof Database>()),
  fundableSpeechMicros: vi.fn(async () => 1000),
}));
vi.mock("../threads/thread-target.js", () => ({
  resolveThreadTarget: async () => ({ kind: "bot", botId: "bot" }),
}));

import type { RouterDeps } from "../router.js";
import { deploymentVoiceFromEnv } from "../voice/deployment-config.js";
import { aiConsentStatus, allowAiConsent, declineAiConsent } from "./ai-consent.js";

function setup() {
  const member = { id: "member", aiConsentReset: 0 };
  const rows = new Map<string, unknown>();
  const upsert = vi.fn(async ({ create }: { create: { recipientKey: string } }) => {
    rows.set(create.recipientKey, create);
    return create;
  });
  const aiDataDecision = { findMany: vi.fn(async () => [...rows.values()]), upsert };
  const deps = {
    env: { agentRuntime: "scripted" },
    prisma: {
      spaceMember: {
        findFirstOrThrow: async () => member,
        findUnique: vi.fn(async () => null),
        findMany: vi.fn(async () => []),
      },
      organizationModelConnection: { findFirst: vi.fn(async () => null) },
      userModelPreference: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
      spaceSettingOverride: { findUnique: vi.fn(async () => null) },
      userModelRoleChoice: { findMany: vi.fn(async () => []) },
      spaceModelRoleChoice: { findMany: vi.fn(async () => []) },
      userModelCredential: { findMany: vi.fn(async () => []) },
      secret: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
      bot: { findMany: vi.fn(async () => []) },
      routine: { findMany: vi.fn(async () => []) },
      userVoicePreference: {
        findFirst: vi.fn(async () => ({ credential: { provider: "openai" }, voiceId: "alloy" })),
        findMany: vi.fn(async () => [{ credential: { provider: "openai" } }]),
      },
      spaceMemoryConfig: { findUnique: vi.fn(async () => null) },
      deploymentSettings: { findUnique: vi.fn(async () => null) },
      aiDataDecision,
      $transaction: vi.fn(async (write: (tx: unknown) => Promise<unknown>) =>
        write({ aiDataDecision, $queryRaw: async () => [member] }),
      ),
    },
  } as unknown as RouterDeps;
  return { deps, upsert, actor: { userId: "user", spaceId: "space" } as Actor };
}
describe("consent grants", () => {
  it("requires fresh consent when the selected organization endpoint changes", async () => {
    const { deps, actor } = setup();
    deps.env.agentRuntime = "pi";
    vi.mocked(deps.prisma.spaceMember.findUnique).mockResolvedValue({
      organizationModelConnectionId: "shared-model",
      organizationModelProvider: "openai-compatible",
      organizationModelId: "fixture-model",
    } as never);
    vi.mocked(deps.prisma.organizationModelConnection.findFirst).mockResolvedValue({
      secretId: "fixture-secret",
      ciphertext: "fixture-cipher",
    } as never);
    const load = vi.fn();
    deps.secrets = { load } as never;
    const disclosure = async (path: string) => {
      load.mockResolvedValue(
        JSON.stringify({
          kind: "openai_compatible",
          baseUrl: `https://models.example.test/${path}`,
          apiKey: "fixture-model-key",
        }),
      );
      const status = await aiConsentStatus(deps, actor, { uses: ["model"] });
      return status.recipients[0]!;
    };
    const first = await disclosure("first");
    vi.mocked(deps.prisma.aiDataDecision.findMany).mockResolvedValue([
      { recipientKey: first.key, decision: "ALLOWED", version: AI_DISCLOSURE_VERSION, revision: 1 },
    ] as never);
    const moved = await disclosure("second");
    expect(first.name).toContain("(https://models.example.test)");
    expect(moved.name).toBe(first.name);
    expect(moved.key).not.toBe(first.key);
    expect(moved.allowed).toBe(false);
  });

  it("discloses the provider when the selected organization key cannot be read", async () => {
    const { deps, actor } = setup();
    deps.env.agentRuntime = "pi";
    vi.mocked(deps.prisma.spaceMember.findUnique).mockResolvedValue({
      organizationModelConnectionId: "shared-model",
      organizationModelProvider: "openai-compatible",
      organizationModelId: "fixture-model",
    } as never);
    vi.mocked(deps.prisma.organizationModelConnection.findFirst).mockResolvedValue({
      secretId: "fixture-secret",
      ciphertext: "fixture-cipher",
    } as never);
    deps.secrets = {
      load: vi.fn().mockRejectedValue(new Error("Fixture secret unavailable")),
    } as never;

    const status = await aiConsentStatus(deps, actor, { uses: ["model"] });

    expect(status.recipients).toEqual([
      expect.objectContaining({ name: "Custom AI server", allowed: false }),
    ]);
  });

  it("omits deployment defaults for a BYOK user with no connected model", async () => {
    const { deps, actor } = setup();
    deps.env.agentRuntime = "pi";
    deps.env.deploymentModelConfigured = true;
    deps.env.defaultProvider = "openai-compatible";
    deps.env.defaultModel = "default-model";
    deps.billing = {
      modelCreditsEnabled: true,
      modelFundingAccess: vi
        .fn()
        .mockResolvedValue({ creditsAvailable: false, creditPurchasesEnabled: true }),
    } as unknown as RouterDeps["billing"];

    const status = await aiConsentStatus(deps, actor, { uses: ["model"] });

    expect(status.recipients).toEqual([]);
  });

  it("lists the deployment's cloud service but not a helper on the person's own connection", async () => {
    const { deps, actor } = setup();
    deps.env.agentRuntime = "pi";
    deps.cloudAgent = {
      key: "test",
      spaceId: actor.spaceId,
      provider: { describe: () => ({ id: "cursor", capabilities: { offline: false } }) },
    } as RouterDeps["cloudAgent"];
    vi.mocked(deps.prisma.userModelPreference.findMany).mockResolvedValue([
      {
        modelId: "helper-model",
        credential: { provider: "anthropic", secretId: "test-secret" },
      },
    ] as never);
    const status = await aiConsentStatus(deps, actor, { botId: "bot", uses: ["model"] });
    expect(status.recipients.map((recipient) => recipient.name)).toEqual(["Cursor"]);
    expect(deps.prisma.userVoicePreference.findMany).not.toHaveBeenCalled();
    expect(deps.prisma.bot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { in: ["bot"] } }) }),
    );
    expect(deps.prisma.routine.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          botId: { in: ["bot"] },
          OR: [{ active: true }],
        }),
      }),
    );
  });
  it("discloses the user's connected environment and asks again when it moves", async () => {
    const { deps, actor } = setup();
    deps.cloudAgent = {
      key: "test",
      spaceId: actor.spaceId,
      provider: { describe: () => ({ id: "cursor", capabilities: { offline: false } }) },
    } as RouterDeps["cloudAgent"];
    const launch = {
      key: "mcp:launch",
      spaceId: actor.spaceId,
      baseUrl: "https://launch.example.test/mcp",
      provider: {
        describe: () => ({ id: "t3code", capabilities: { launch: true, reply: false } }),
      },
    };
    const personal = {
      ...launch,
      key: "mcp:personal",
      baseUrl: "https://own.example.test/mcp",
      personal: true,
    };
    const recipients = async (baseUrl: string) => {
      const reply = {
        key: "mcp:server",
        spaceId: actor.spaceId,
        baseUrl,
        provider: {
          describe: () => ({
            id: "t3code",
            capabilities: { launch: false, reply: true, offline: false },
          }),
        },
      };
      deps.userCloudAgents = {
        listForActor: async ({ botIds }: { botIds?: string[] }) =>
          botIds?.includes("bot") ? [launch, reply, personal] : [],
      } as unknown as RouterDeps["userCloudAgents"];
      return (await aiConsentStatus(deps, actor, { botId: "bot", uses: ["model"] })).recipients;
    };
    const first = await recipients("https://t3.example.test/mcp");
    expect(first.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([
        "T3 Code (https://t3.example.test)",
        "T3 Code (https://launch.example.test)",
        "Cursor",
      ]),
    );
    expect(first.some((entry) => entry.name.includes("own.example.test"))).toBe(false);
    const key = first.find((entry) => entry.name.includes("https://t3.example.test"))!.key;
    const moved = await recipients("https://t3-2.example.test/mcp");
    expect(moved.find((entry) => entry.name.includes("https://t3-2.example.test"))!.key).not.toBe(
      key,
    );
  });
  it("allows what an agent's own check showed, wherever its work goes", async () => {
    const { deps, actor, upsert } = setup();
    const connection = (key: string, id: string, baseUrl?: string) => ({
      key,
      spaceId: actor.spaceId,
      baseUrl,
      provider: { describe: () => ({ id, capabilities: { offline: false } }) },
    });
    deps.cloudAgent = connection("deployment", "cursor") as RouterDeps["cloudAgent"];
    const t3 = connection("mcp:one", "t3code", "https://one.example.test/mcp");
    const other = connection("mcp:two", "t3code", "https://two.example.test/mcp");
    // The target agent first has neither environment, so its work goes to the deployment, then
    // only the second one; any agent's first choice is the first environment.
    let assigned: typeof t3 | null = null;
    deps.userCloudAgents = {
      listForActor: async ({ botIds }: { botIds?: string[] }) =>
        botIds ? (assigned ? [assigned] : []) : [t3, other],
    } as unknown as RouterDeps["userCloudAgents"];
    for (const name of ["Cursor", "T3 Code (https://two.example.test)"]) {
      if (name !== "Cursor") assigned = other;
      const shown = await aiConsentStatus(deps, actor, { botId: "bot", uses: ["model"] });
      expect(shown.recipients.some((entry) => entry.name.includes("one.example.test"))).toBe(false);
      const recipient = shown.recipients.find((entry) => entry.name === name)!;
      // The client allows without the target, as mobile does.
      await allowAiConsent(deps, actor, {
        scope: shown.scope,
        version: shown.version,
        keys: [recipient.key],
      });
    }
    expect(upsert).toHaveBeenCalledTimes(2);
  });
  it.each([
    ["the deployment's connection", "openrouter", ["anthropic"], ["OpenRouter"]],
    ["the member's own connection", "openrouter", ["anthropic", "openrouter"], []],
    ["no connection at all", "xai", ["anthropic"], []],
  ])("asks about a bot's own fallback on %s", async (_, provider, connected, expected) => {
    const { deps, actor } = setup();
    deps.env.agentRuntime = "pi";
    deps.env.deploymentModelConfigured = true;
    deps.env.defaultProvider = "openrouter";
    deps.env.defaultModel = "default-model";
    deps.billing = {
      modelCreditsEnabled: true,
      modelFundingAccess: async () => ({ creditsAvailable: true, creditPurchasesEnabled: true }),
    } as unknown as RouterDeps["billing"];
    vi.mocked(deps.prisma.userModelCredential.findMany).mockImplementation((async (args: {
      where: object;
    }) =>
      connected
        .filter((name) => JSON.stringify(args.where).includes(`"${name}"`))
        .map((name) => ({
          id: `${name}-credential`,
          provider: name,
          secretId: `${name}-secret`,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        }))) as never);
    // The saved connection is another member's, so this one runs the model on their own.
    Object.assign(deps.prisma.userModelCredential, { findFirst: vi.fn(async () => null) });
    vi.mocked(deps.prisma.bot.findMany).mockResolvedValue([
      {
        modelProvider: "anthropic",
        modelId: "bot-model",
        fallbackModel: { provider, modelId: "backup-model", credentialId: "another-members" },
      },
    ] as never);

    const { recipients } = await aiConsentStatus(deps, actor, { botId: "bot", uses: ["model"] });

    expect(recipients.map(({ name, optional }) => ({ name, optional }))).toEqual(
      expected.map((name) => ({ name, optional: true })),
    );
  });
  it("includes an inactive routine only when the check is for that routine", async () => {
    const { deps, actor } = setup();
    deps.env.agentRuntime = "pi";
    await aiConsentStatus(deps, actor, { routineId: "routine-1", uses: ["model"] });
    expect(deps.prisma.routine.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ active: true }, { id: "routine-1" }],
        }),
      }),
    );
  });
  it("leaves out a picture service the person connected themselves", async () => {
    const { deps, actor } = setup();
    deps.env.agentRuntime = "pi";
    vi.mocked(deps.prisma.userModelCredential.findMany).mockResolvedValue([
      {
        id: "image-credential",
        provider: "openai",
        label: "fixture",
        secretId: "image-secret",
        createdAt: new Date(0),
        updatedAt: new Date(0),
      },
    ] as never);

    const status = await aiConsentStatus(deps, actor, { uses: ["model"] });

    expect(status.recipients).toEqual([]);
  });
  it("leaves out every purpose's models on the person's own connections", async () => {
    const { deps, actor } = setup();
    deps.env.agentRuntime = "pi";
    vi.mocked(deps.prisma.userModelRoleChoice.findMany).mockResolvedValue([
      {
        role: "main",
        position: 1,
        provider: "anthropic",
        modelId: "claude-backup",
        thinkingLevel: null,
      },
    ] as never);
    vi.mocked(deps.prisma.userModelCredential.findMany).mockResolvedValue([
      {
        id: "backup-credential",
        userId: actor.userId,
        provider: "anthropic",
        label: "fixture",
        secretId: "backup-secret",
        createdAt: new Date(0),
        updatedAt: new Date(0),
      },
    ] as never);

    const status = await aiConsentStatus(deps, actor, { uses: ["model"] });

    expect(status.recipients).toEqual([]);
    expect(deps.prisma.userModelRoleChoice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: actor.userId },
        orderBy: [{ role: "asc" }, { position: "asc" }],
      }),
    );
    expect(deps.prisma.spaceModelRoleChoice.findMany).not.toHaveBeenCalled();
  });
  it("discloses a Space's own models instead of the account's when it overrides them", async () => {
    const { deps, actor } = setup();
    deps.env.agentRuntime = "pi";
    vi.mocked(deps.prisma.spaceSettingOverride.findUnique).mockResolvedValue({
      setting: "models",
    } as never);
    await aiConsentStatus(deps, actor, { uses: ["model"] });
    expect(deps.prisma.spaceModelRoleChoice.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: actor.userId, spaceId: actor.spaceId } }),
    );
    expect(deps.prisma.userModelRoleChoice.findMany).not.toHaveBeenCalled();
  });
  it("leaves out the person's own voice connections", async () => {
    const { deps, actor } = setup();
    vi.mocked(deps.prisma.userVoicePreference.findMany).mockResolvedValue([
      { credential: { provider: "openai" } },
      { credential: { provider: "elevenlabs" } },
    ] as never);
    expect((await aiConsentStatus(deps, actor)).recipients).toEqual([]);
    expect((await aiConsentStatus(deps, actor, { uses: ["voice"] })).recipients).toEqual([]);
  });
  it("returns an operator policy without requiring a hosted provider", async () => {
    const { deps, actor } = setup();
    deps.env.privacyPolicyUrl = "https://example.com/privacy";
    expect((await aiConsentStatus(deps, actor)).privacyUrl).toBe("https://example.com/privacy");
  });
  it("rejects stale disclosures, unknown recipients, and a changed account or Space", async () => {
    const { deps, actor, upsert } = setup();
    deps.cloudAgent = {
      key: "test",
      spaceId: actor.spaceId,
      provider: { describe: () => ({ id: "cursor", capabilities: { offline: false } }) },
    } as RouterDeps["cloudAgent"];
    const current = await aiConsentStatus(deps, actor);
    const input = {
      scope: current.scope,
      version: current.version,
      keys: [current.recipients[0]!.key],
    };
    for (const invalid of [
      { ...input, version: "old" },
      { ...input, scope: "different-account" },
      { ...input, keys: ["unknown"] },
    ]) {
      await expect(allowAiConsent(deps, actor, invalid)).rejects.toThrow("changed");
    }
    expect(upsert).not.toHaveBeenCalled();
    await allowAiConsent(deps, actor, input);
    expect(upsert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        create: {
          userId: actor.userId,
          spaceId: actor.spaceId,
          recipientKey: input.keys[0],
          version: AI_DISCLOSURE_VERSION,
          decision: "ALLOWED",
          revision: 1,
        },
      }),
    );
  });
});

function includedSpeechSetup() {
  const fixture = setup();
  const { deps } = fixture;
  const price = {
    model: "speech",
    unit: "characters",
    microsPerUnit: 1,
    maxRequestMicros: 100,
    source: "https://pricing.example/speech",
    version: "test",
  };
  deps.env.deploymentVoice = deploymentVoiceFromEnv(
    JSON.stringify({
      provider: "openai-compatible",
      allowUnmeteredUsage: true,
      voiceId: "fixture-voice",
      connection: {
        plaintext: "fake-operator-secret",
        baseUrl: "https://speech.example/v1",
        sttBaseUrl: "https://recognition.example/v1",
      },
      pricing: {
        synthesize: price,
        transcribe: { ...price, model: "recognition", unit: "seconds" },
      },
    }),
  );
  vi.mocked(deps.prisma.userVoicePreference.findFirst).mockResolvedValue(null);
  vi.mocked(deps.prisma.userVoicePreference.findMany).mockResolvedValue([]);
  Object.assign(deps.prisma, {
    spaceVoicePreference: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) },
  });
  return fixture;
}

it("requires consent for included speech and a separate recognition endpoint without exposing credentials", async () => {
  const { deps, actor, upsert } = includedSpeechSetup();
  const status = await aiConsentStatus(deps, actor, { uses: ["voice"] });
  expect(status.recipients).toHaveLength(2);
  expect(status.recipients.every((recipient) => !recipient.allowed)).toBe(true);
  const disclosure = JSON.stringify(status);
  expect(disclosure).toContain("https://speech.example");
  expect(disclosure).toContain("https://recognition.example");
  expect(disclosure).not.toContain("fake-operator-secret");
  const granted = await allowAiConsent(deps, actor, {
    scope: status.scope,
    version: status.version,
    keys: status.recipients.map((recipient) => recipient.key),
  });
  expect(upsert).toHaveBeenCalledTimes(2);
  expect(granted.recipients.every((recipient) => recipient.allowed)).toBe(true);
});

it("omits unavailable included speech and respects an explicitly empty Space voice copy", async () => {
  const { deps, actor } = includedSpeechSetup();
  vi.mocked(fundableSpeechMicros).mockResolvedValueOnce(0);
  expect((await aiConsentStatus(deps, actor, { uses: ["voice"] })).recipients).toEqual([]);
  vi.mocked(deps.prisma.spaceSettingOverride.findUnique).mockResolvedValue({
    setting: "voice",
  } as never);
  expect((await aiConsentStatus(deps, actor, { uses: ["voice"] })).recipients).toEqual([]);
  expect(
    (await aiConsentStatus(deps, actor, { uses: ["voice"], settingsScope: "account" })).recipients,
  ).toHaveLength(2);
});

it("grants included speech for the account copy only when the grant names it", async () => {
  const { deps, actor, upsert } = includedSpeechSetup();
  vi.mocked(deps.prisma.spaceSettingOverride.findUnique).mockResolvedValue({
    setting: "voice",
  } as never);
  const reviewed = await aiConsentStatus(deps, actor, {
    uses: ["voice"],
    settingsScope: "account",
  });
  const keys = reviewed.recipients.map((recipient) => recipient.key);
  expect(keys).toHaveLength(2);
  await expect(
    allowAiConsent(deps, actor, { scope: reviewed.scope, version: reviewed.version, keys }),
  ).rejects.toThrow("AI data sharing changed");
  await allowAiConsent(deps, actor, {
    scope: reviewed.scope,
    version: reviewed.version,
    keys,
    settingsScope: "account",
  });
  expect(upsert).toHaveBeenCalledTimes(2);
});

it("asks only for the endpoint that will transcribe audio", async () => {
  const { deps, actor } = includedSpeechSetup();
  const status = await aiConsentStatus(deps, actor, {
    uses: ["voice"],
    voiceOperation: "transcribe",
  });
  expect(status.recipients.map((recipient) => recipient.name)).toEqual([
    "Self-hosted (https://recognition.example)",
  ]);
});

it("asks only for the endpoint that will synthesize speech", async () => {
  const { deps, actor } = includedSpeechSetup();
  const status = await aiConsentStatus(deps, actor, {
    uses: ["voice"],
    voiceOperation: "synthesize",
  });
  expect(status.recipients.map((recipient) => recipient.name)).toEqual([
    "Self-hosted (https://speech.example)",
  ]);
});

it("asks nothing when the person's own voice overrides included speech", async () => {
  const { deps, actor } = includedSpeechSetup();
  vi.mocked(deps.prisma.userVoicePreference.findFirst).mockResolvedValue({
    credential: { provider: "openai" },
    voiceId: "alloy",
  } as never);
  const status = await aiConsentStatus(deps, actor, { uses: ["voice"] });
  expect(status.recipients).toEqual([]);
  const live = await aiConsentStatus(deps, actor, { uses: ["voice"], liveVoice: true });
  expect(live.recipients).toEqual([
    expect.objectContaining({
      ...aiRecipient({ provider: "openai", use: "voice" }),
      allowed: true,
    }),
  ]);
  expect(fundableSpeechMicros).not.toHaveBeenCalled();
});

it("allows included speech consent with saved non-default voice preferences", async () => {
  const { deps, actor, upsert } = includedSpeechSetup();
  vi.mocked(deps.prisma.userVoicePreference.findMany).mockResolvedValue([
    { credential: { provider: "openai" }, isDefault: false, voiceId: "alloy" },
  ] as never);
  const reviewed = await aiConsentStatus(deps, actor, { uses: ["voice"] });
  const granted = await allowAiConsent(deps, actor, {
    scope: reviewed.scope,
    version: reviewed.version,
    keys: reviewed.recipients.map((recipient) => recipient.key),
  });
  expect(upsert).toHaveBeenCalledTimes(2);
  expect(
    granted.recipients.filter((recipient) =>
      reviewed.recipients.some((r) => r.key === recipient.key),
    ),
  ).toHaveLength(2);
  expect(granted.recipients.filter((recipient) => recipient.allowed)).toHaveLength(2);
});

it("offers backups only for live calls and allows declining without blocking primary speech", async () => {
  const { deps, actor, upsert } = includedSpeechSetup();
  const deployment = deps.env.deploymentVoice!;
  deployment.provider = "google";
  deployment.connection = { plaintext: "fake-primary" };
  deployment.liveFallbacks = [
    {
      provider: "openai",
      connection: { plaintext: "fake-backup" },
      voiceId: "marin",
      pricing: { ...deployment.pricing.transcribe, unit: "seconds" },
    },
  ];
  const speech = await aiConsentStatus(deps, actor, { uses: ["voice"] });
  expect(speech.recipients).toHaveLength(1);
  const live = await aiConsentStatus(deps, actor, { uses: ["voice"], liveVoice: true });
  expect(live.recipients).toHaveLength(2);
  const backup = live.recipients.find((r) => r.optional)!;
  expect(backup.allowed).toBe(false);
  await declineAiConsent(deps, actor, {
    scope: live.scope,
    version: live.version,
    keys: [backup.key],
  });
  expect(upsert).toHaveBeenCalledTimes(1);
  const declined = await aiConsentStatus(deps, actor, { uses: ["voice"], liveVoice: true });
  expect(declined.recipients.find((r) => r.key === backup.key)).toMatchObject({
    allowed: false,
    declined: true,
  });
  const restored = await allowAiConsent(deps, actor, {
    scope: declined.scope,
    version: declined.version,
    keys: [backup.key],
  });
  expect(restored.recipients.find((r) => r.key === backup.key)).toMatchObject({
    allowed: true,
    declined: false,
  });
});
