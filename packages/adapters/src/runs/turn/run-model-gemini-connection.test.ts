import { afterEach, expect, it, vi } from "vitest";
import { serializeModelSecret } from "../../models/model-secret.js";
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
      user: { findUnique: async () => null },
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
  return { deps, read, unavailableSecrets };
}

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
