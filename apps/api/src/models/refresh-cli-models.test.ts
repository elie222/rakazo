import { parseModelSecret, serializeModelSecret } from "@rakazo/adapters";
import { ClientError } from "@rakazo/core";
import { expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { refreshCliModels } from "./refresh-cli-models.js";

const probe = async () => ({
  models: [{ id: "new", label: "New model", thinkingLevels: ["high" as const] }],
});

const actor = {
  userId: "member",
  spaceId: "space",
  email: "member@example.test",
  isDeploymentOwner: false,
};
const input = { provider: "fixture", credentialId: "connection" };
function fixture(profileId = "original", lockedModels = ["retired"]) {
  const credential = {
    id: input.credentialId,
    secretId: "stable",
    provider: input.provider,
    userId: actor.userId,
    updatedAt: new Date(0),
    createdAt: new Date(0),
  };
  const snapshot = (id: string, enabledModelIds = ["retired"]) =>
    serializeModelSecret({
      kind: "cli",
      profileId: id,
      enabledModelIds,
      modelThinkingLevels: { retired: ["low"] },
      maxTokens: 2048,
    });
  let saved: string | undefined;
  const update = vi.fn(({ data }: { where: { id: string }; data: { ciphertext: string } }) => {
    saved = data.ciphertext;
  });
  const lockCatalog = vi.fn(async () => [{ id: credential.secretId }]);
  const tx = {
    $queryRaw: lockCatalog,
    $executeRaw: vi.fn(),
    secret: {
      findFirst: async () => ({ ciphertext: saved ?? snapshot(profileId, lockedModels) }),
      update,
    },
  };
  const bots = vi.fn(async ({ where }: { where: { modelProvider?: string } }) =>
    where.modelProvider
      ? [{ name: "Shared", modelId: "retired", modelCredentialId: "foreign", routines: [] }]
      : [],
  );
  const held = vi.fn(async () => []);
  const prisma = {
    space: { findUniqueOrThrow: async () => ({ organization: { allowPersonalModels: true } }) },
    $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn({ ...prisma, ...tx }),
    secret: { findFirst: async () => ({ ciphertext: saved ?? snapshot("original") }) },
    userModelCredential: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        where.id === credential.id ? credential : null,
      findMany: async () => [credential],
    },
    userModelPreference: { findMany: async () => [] },
    bot: { findMany: bots },
    routine: {
      findMany: async ({ where }: { where: { accountFailures?: unknown } }) =>
        where.accountFailures
          ? held()
          : [
              { name: "Morning", modelId: "retired" },
              {
                name: "Inherited",
                modelId: null,
                bot: { modelId: "retired", modelCredentialId: null },
              },
              {
                name: "Pinned",
                modelId: null,
                bot: { modelId: "retired", modelCredentialId: credential.id },
              },
              { name: "Unrelated", modelId: "never-offered" },
            ],
    },
    userModelRoleChoice: {
      findMany: async () => [
        { role: "main", position: 0, modelId: "retired", credentialId: credential.id },
      ],
    },
    spaceModelRoleChoice: { findMany: async () => [] },
  };
  const deps = {
    prisma,
    secrets: {
      load: async (value: string) => value,
      put: async (ciphertext: string) => ({ ciphertext }),
    },
  } as unknown as RouterDeps;
  return { deps, update, bots, held, lockCatalog };
}

it("refreshes the same secret without changing preferences or roles and reports shared assignments", async () => {
  const { deps, update, bots, held } = fixture();
  expect(await refreshCliModels(deps, actor, input, undefined, probe)).toEqual({
    affectedNames: ["Account · main model", "Inherited", "Morning", "Pinned", "Shared"],
  });
  expect(held).toHaveBeenCalledOnce();
  const { where, data } = update.mock.calls[0]![0];
  expect(where).toEqual({ id: "stable" });
  expect(parseModelSecret(data.ciphertext)).toMatchObject({
    profileId: "original",
    enabledModelIds: ["new"],
    modelLabels: { new: "New model" },
    modelThinkingLevels: { new: ["high"] },
    maxTokens: 2048,
  });
  expect(bots).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        space: expect.objectContaining({ memberships: { some: { userId: actor.userId } } }),
        modelProvider: input.provider,
        modelId: { notIn: ["new"] },
        archivedAt: null,
        OR: expect.arrayContaining([
          { space: { memberships: { some: { userId: actor.userId, role: "owner" } } } },
        ]),
      },
    }),
  );
});

it("keeps unresolved assignments visible across refreshes until another profile serves them", async () => {
  const { deps } = fixture();
  const refresh = () => refreshCliModels(deps, actor, input, undefined, probe);
  const first = await refresh();
  expect(first.affectedNames).toContain("Morning");
  expect(await refresh()).toEqual(first);

  const credentials = deps.prisma.userModelCredential;
  const [original] = await credentials.findMany();
  const alternate = {
    ...original,
    id: "alternate",
    secretId: "second",
    updatedAt: new Date(1),
    createdAt: new Date(1),
  };
  Object.assign(credentials, { findMany: async () => [alternate, original] });
  expect((await refresh()).affectedNames).toEqual(["Account · main model", "Pinned"]);
});

it("records the loss of the last offered model and reports every affected assignment", async () => {
  const { deps, update } = fixture();
  expect(
    await refreshCliModels(deps, actor, input, undefined, async () => ({ models: [] })),
  ).toEqual({
    affectedNames: ["Account · main model", "Inherited", "Morning", "Pinned", "Shared"],
  });
  const { data } = update.mock.calls[0]![0];
  expect(parseModelSecret(data.ciphertext)).not.toHaveProperty("modelThinkingLevels");
  expect(parseModelSecret(data.ciphertext)).toMatchObject({
    profileId: "original",
    enabledModelIds: [],
    modelLabels: {},
    maxTokens: 2048,
  });
});

it("does not report bot or routine pins masked by a Space model lock", async () => {
  const { deps } = fixture();
  const lock = { modelProvider: "another", modelId: "available" };
  // Apply the Space policy filter to both collections, leaving the account choice independent.
  for (const table of [deps.prisma.bot, deps.prisma.routine]) {
    Object.assign(table, {
      findMany: async ({
        where,
      }: {
        where: { space?: { OR?: { policy: Partial<typeof lock> | null }[] } };
      }) => {
        if (!where.space) return [];
        const allowed =
          where.space.OR?.some(
            ({ policy }) =>
              policy &&
              Object.entries(policy).every(
                ([field, value]) => lock[field as keyof typeof lock] === value,
              ),
          ) ?? true;
        return allowed
          ? [
              {
                name: table === deps.prisma.bot ? "Hidden bot" : "Hidden routine",
                modelId: "retired",
              },
            ]
          : [];
      },
    });
  }
  expect(await refreshCliModels(deps, actor, input, undefined, probe)).toEqual({
    affectedNames: ["Account · main model"],
  });
});

it("cannot overwrite a replacement profile during refresh", async () => {
  const { deps, update } = fixture("replacement");
  await expect(refreshCliModels(deps, actor, input, undefined, probe)).rejects.toMatchObject({
    kind: "CONFLICT",
  });
  expect(update).not.toHaveBeenCalled();
});

it("rejects an older probe after another refresh of the same profile commits", async () => {
  const { deps, update } = fixture("original", ["newer"]);
  await expect(refreshCliModels(deps, actor, input, undefined, probe)).rejects.toMatchObject({
    kind: "CONFLICT",
  });
  expect(update).not.toHaveBeenCalled();
});

it("keeps the server refusal when a provider is no longer allowed", async () => {
  const { deps, update } = fixture();
  const refusal = new ClientError("BAD_REQUEST", "Provider disabled", "model_provider_not_allowed");
  await expect(
    refreshCliModels(deps, actor, input, undefined, async () => {
      throw refusal;
    }),
  ).rejects.toBe(refusal);
  expect(update).not.toHaveBeenCalled();
});

it("preserves repair advice if an assignment lookup fails and the member retries", async () => {
  const { deps, bots, update, held } = fixture();
  bots.mockRejectedValueOnce(new Error("unavailable"));
  await expect(refreshCliModels(deps, actor, input, undefined, probe)).rejects.toThrow(
    "unavailable",
  );
  expect(update).not.toHaveBeenCalled();
  expect(held).not.toHaveBeenCalled();
  const result = await refreshCliModels(deps, actor, input, undefined, probe);
  expect(result.affectedNames).toEqual(expect.arrayContaining(["Inherited", "Morning", "Shared"]));
  expect(update).toHaveBeenCalledOnce();
});

it("returns reconnect advice but keeps unexpected probe output private", async () => {
  const { deps, update } = fixture();
  const hint = "Sign in again to refresh the models on your CLI account.";
  await expect(
    refreshCliModels(deps, actor, input, undefined, async () => {
      throw new ClientError("BAD_REQUEST", hint);
    }),
  ).rejects.toThrow(hint);
  await expect(
    refreshCliModels(deps, actor, input, undefined, async () => {
      throw new Error("private output");
    }),
  ).rejects.toThrow("Could not refresh models from this CLI account.");
  expect(update).not.toHaveBeenCalled();
});

it("reports a disconnect between the credential and secret reads", async () => {
  const { deps, update } = fixture();
  Object.assign(deps.prisma.secret, {
    findFirst: async () => null,
  });
  const inspect = vi.fn(probe);
  await expect(refreshCliModels(deps, actor, input, undefined, inspect)).rejects.toMatchObject({
    kind: "NOT_FOUND",
  });
  expect(inspect).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it("reports inherited routines when a shared override is unavailable to this member", async () => {
  const { deps } = fixture();
  const shared = {
    modelProvider: "other",
    modelId: "regular",
    modelCredentialId: "teammate",
    name: "Fallback",
    routines: [{ name: "Daily" }],
  };
  Object.assign(deps.prisma.bot, {
    findMany: async ({ where }: { where: { modelProvider?: string | null } }) =>
      where.modelProvider === undefined
        ? [shared, { ...shared, name: "Connected", modelProvider: input.provider, routines: [] }]
        : [],
  });
  const credentials = deps.prisma.userModelCredential;
  const connected = await credentials.findMany();
  Object.assign(credentials, {
    findMany: async ({ where }: { where: { provider: string } }) =>
      where.provider === input.provider ? connected : [],
  });
  const { affectedNames } = await refreshCliModels(deps, actor, input, undefined, probe);
  expect(affectedNames).toContain("Fallback");
  expect(affectedNames).toContain("Daily");
  expect(affectedNames).not.toContain("Connected");
});

it("includes a routine committed while refresh waits for the catalog write lock", async () => {
  const { deps, bots, update, lockCatalog } = fixture();
  bots.mockResolvedValue([]);
  Object.assign(deps.prisma.userModelRoleChoice, { findMany: async () => [] });
  const routines: { name: string; modelId: string }[] = [];
  Object.assign(deps.prisma.routine, {
    findMany: async ({ where }: { where: { accountFailures?: unknown } }) =>
      where.accountFailures ? [] : [...routines],
  });
  lockCatalog.mockImplementationOnce(async () => {
    routines.push({ name: "Just saved", modelId: "retired" });
    return [{ id: "stable" }];
  });
  const refresh = () => refreshCliModels(deps, actor, input, undefined, probe);
  expect(await refresh()).toEqual({ affectedNames: ["Just saved"] });
  expect(parseModelSecret(update.mock.calls[0]![0].data.ciphertext)).toMatchObject({
    unresolvedModelIds: ["retired"],
  });
  expect(await refresh()).toEqual({ affectedNames: ["Just saved"] });
});
