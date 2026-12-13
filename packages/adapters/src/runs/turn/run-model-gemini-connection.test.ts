import { afterEach, expect, it, vi } from "vitest";
import { revokedCliSecretId, serializeModelSecret } from "../../models/model-secret.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { resolveRunModel } from "./run-model.js";

const provider = "google";
const modelId = "gemini-4-hydrogen";
const owner = { userId: "fixture-owner", spaceId: "fixture-space" };
const member = { ...owner, userId: "fixture-other-member" };

afterEach(() => vi.unstubAllEnvs());

function fixture() {
  const accounts: [string, string][] = [
    ["connection-a", owner.userId],
    ["connection-b", owner.userId],
    ["connection-member", member.userId],
  ];
  const connections = new Map(
    accounts.map(([id, userId]) => [
      id,
      { id, userId, provider, secretId: id, userPreferences: [] },
    ]),
  );
  const unavailableSecrets = new Set<string>();
  const read = vi.fn(async ({ where }: { where: { id: string; userId: string } }) => {
    const row = connections.get(where.id);
    return row?.userId === where.userId && !unavailableSecrets.has(where.id)
      ? {
          id: row.secretId,
          ciphertext: serializeModelSecret({ kind: "api_key", key: `fixture-key-${where.id}` }),
        }
      : null;
  });
  const deps = {
    billingEnabled: false,
    deploymentModelKey: "fixture-deployment-key",
    prisma: {
      deploymentSettings: { findUnique: async () => null },
      spacePolicy: { findUnique: async () => null },
      spaceMember: { findUnique: async () => null },
      spaceSettingOverride: { findUnique: async () => null },
      userModelRoleChoice: { findMany: async () => [] },
      userModelPreference: { findMany: async () => [] },
      bot: {
        findFirst: async ({ where }: { where: { id: string } }) => ({
          modelProvider: provider,
          modelId,
          modelCredentialId: where.id === "bot-a" ? "connection-a" : "connection-b",
          thinkingLevel: null,
        }),
      },
      userModelCredential: {
        findMany: async ({ where }: { where: { userId: string } }) =>
          Array.from(connections.values()).filter((row) => row.userId === where.userId),
        findFirst: async ({ where }: { where: { id: string; userId: string } }) => {
          const row = connections.get(where.id);
          return row?.userId === where.userId ? row : null;
        },
      },
      secret: { findFirst: read },
    },
    secretStore: { load: async (ciphertext: string) => ciphertext },
  } as unknown as ExecutorDeps;
  return { deps, read, unavailableSecrets, connections };
}

it("keeps a revoked pin off the other subscription and the deployment key", async () => {
  const { deps, read, connections } = fixture();
  const pinned = connections.get("connection-a")!;
  pinned.provider = "antigravity-cli";
  pinned.secretId = revokedCliSecretId(pinned.id);
  connections.get("connection-b")!.provider = pinned.provider;
  deps.prisma.bot.findFirst = vi
    .fn()
    .mockResolvedValue({
      modelProvider: pinned.provider,
      modelId: "personal",
      modelCredentialId: pinned.id,
    });
  await expect(resolveRunModel(deps, { ...owner, botId: "bot-a" })).rejects.toThrow(
    "Connect that model provider again.",
  );
  expect(read).not.toHaveBeenCalled();
});

it("uses each bot's named connection for the same Gemini model", async () => {
  const { deps } = fixture();
  for (const [botId, connectionId] of [
    ["bot-a", "connection-a"],
    ["bot-b", "connection-b"],
  ]) {
    await expect(resolveRunModel(deps, { ...owner, botId })).resolves.toMatchObject({
      id: modelId,
      connectionId,
      apiKey: `fixture-key-${connectionId}`,
    });
  }
});

it("does not fall back to a deployment key if a saved Gemini secret disappears", async () => {
  vi.stubEnv("PI_DEFAULT_PROVIDER", provider);
  vi.stubEnv("PI_DEFAULT_MODEL", modelId);
  vi.stubEnv("MODEL_CREDIT_OFFERINGS", undefined);
  const { deps, read, unavailableSecrets } = fixture();
  // Disconnect can remove the secret after selection has read the account row.
  unavailableSecrets.add("connection-a");
  await expect(resolveRunModel(deps, { ...owner, botId: "bot-a" })).rejects.toThrow(
    "Connect that model provider again.",
  );
  expect(read.mock.calls.map(([input]) => input.where.id)).toEqual(["connection-a"]);
  await expect(resolveRunModel(deps, { ...owner, botId: "bot-b" })).resolves.toMatchObject({
    apiKey: "fixture-key-connection-b",
  });
});

it("keeps an invited member on their own Gemini key, never the bot owner's", async () => {
  const { deps, read } = fixture();
  await expect(resolveRunModel(deps, { ...member, botId: "bot-b" })).resolves.toMatchObject({
    apiKey: "fixture-key-connection-member",
  });
  expect(read.mock.calls.map(([input]) => input.where)).toEqual([
    { id: "connection-member", userId: member.userId, spaceId: null },
  ]);
});

it("fails rather than reach another provider when the Space's locked model can't run", async () => {
  vi.stubEnv("PI_DEFAULT_PROVIDER", provider);
  vi.stubEnv("PI_DEFAULT_MODEL", modelId);
  vi.stubEnv("MODEL_CREDIT_OFFERINGS", undefined);
  const { deps } = fixture();
  Object.assign(deps, { deploymentModelConfigured: true });
  const prisma = (deps as unknown as { prisma: Record<string, unknown> }).prisma;
  prisma.spacePolicy = {
    findUnique: async () => ({
      modelProvider: "fixture-unconnected-provider",
      modelId: "fixture-locked-model",
      membersCreateBots: true,
      allowedTools: null,
    }),
  };
  await expect(resolveRunModel(deps, { ...owner, botId: "bot-a" })).rejects.toThrow();
});

it("summarizes a pinned inbound turn on its own model even when the bot uses a personal login", async () => {
  const { deps } = fixture();
  const source = {
    modelProvider: provider,
    modelId,
    modelPinned: true,
    trigger: "webhook",
    thinkingLevel: null,
  };
  const findFirst = vi.fn<() => Promise<typeof source | null>>(async () => source);
  const personal = {
    id: "personal",
    provider: "antigravity-cli",
    secretId: "personal",
    userId: member.userId,
    userPreferences: [],
  };
  const load = deps.prisma.secret.findFirst;
  Object.assign(deps.prisma.secret, {
    findFirst: (args: { where: { id: string } }) =>
      args.where.id === personal.id
        ? {
            ciphertext: serializeModelSecret({
              kind: "cli",
              profileId: "00000000-0000-4000-8000-000000000001",
              enabledModelIds: ["personal"],
            }),
          }
        : load(args),
  });
  Object.assign(deps.prisma.userModelCredential, {
    findFirst: async ({ where }: { where: { id: string } }) =>
      where.id === personal.id ? personal : null,
  });
  Object.assign(deps, { runtime: { describe: () => ({ capabilities: { scripted: false } }) } });
  Object.assign(deps.prisma, {
    run: { findFirst },
    bot: {
      findFirst: async () => ({
        modelProvider: personal.provider,
        modelId: "personal",
        modelCredentialId: personal.id,
      }),
    },
  });
  const scope = { ...member, botId: "bot-a", summaryOf: { threadId: "thread", runId: "run" } };
  await expect(resolveRunModel(deps, scope)).resolves.toMatchObject({
    provider,
    id: modelId,
    apiKey: "fixture-key-connection-member",
  });
  expect(findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { ...member, botId: "bot-a", threadId: "thread", id: "run", status: "completed" },
    }),
  );
  source.modelProvider = "missing";
  await expect(resolveRunModel(deps, scope)).rejects.toThrow();
  findFirst.mockResolvedValueOnce(null);
  await expect(resolveRunModel(deps, scope)).rejects.toThrow();
});

it("compacts a disconnected scheduled pin only with the bot's named key in the requester's account", async () => {
  const { deps, read } = fixture();
  const source = {
    modelProvider: "disconnected",
    modelId: "old-model",
    modelPinned: true,
    clientNonce: "routine-timer:timer:2026-01-01T00:00:00.000Z",
    trigger: "routine",
    thinkingLevel: "high",
  };
  Object.assign(deps.prisma, { run: { findFirst: async () => source } });
  const scope = { ...owner, botId: "bot-b", summaryOf: { threadId: "thread", runId: "run" } };
  await expect(resolveRunModel(deps, scope)).resolves.toMatchObject({
    provider,
    id: modelId,
    connectionId: "connection-b",
    apiKey: "fixture-key-connection-b",
    thinkingLevel: null,
  });

  read.mockClear();
  await expect(resolveRunModel(deps, { ...scope, ...member })).rejects.toThrow();
  source.trigger = "webhook";
  await expect(resolveRunModel(deps, scope)).rejects.toThrow();
  source.trigger = "routine";
  source.clientNonce = "routine-event:delivery";
  await expect(resolveRunModel(deps, scope)).rejects.toThrow();
  source.clientNonce = "routine-once:timer:2026-01-01T00:00:00.000Z";
  source.modelProvider = "antigravity-cli";
  await expect(resolveRunModel(deps, scope)).rejects.toThrow();
  source.modelProvider = "disconnected";
  for (const bot of [
    { modelProvider: "antigravity-cli", modelId: "personal", modelCredentialId: "connection-a" },
    { modelProvider: provider, modelId, modelCredentialId: null },
  ]) {
    Object.assign(deps.prisma.bot, { findFirst: async () => bot });
    await expect(resolveRunModel(deps, scope)).rejects.toThrow();
  }
  expect(read).not.toHaveBeenCalled();
});
