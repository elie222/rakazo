import { modelRoleChoiceKey } from "@rakazo/contracts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { asSystem } from "../database/row-security.js";
import { setSpaceSettingOverride } from "../spaces/space-settings.js";
import { getModelRole, mediaModelPrimaries, updateModelRole } from "./model-roles.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("model roles (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `model-roles-user-${suffix}`;
  const organizationId = `model-roles-organization-${suffix}`;
  const spaceId = `model-roles-space-${suffix}`;
  const otherSpaceId = `model-roles-other-space-${suffix}`;
  const anthropic = `model-roles-anthropic-${suffix}`;
  const compatible = `model-roles-compatible-${suffix}`;
  // A Space's own copy; see the account test below for the member's defaults.
  const scope = { userId, spaceId, scope: "space" as const };
  let prisma: PrismaClient;
  let close: () => Promise<void>;

  const mainRows = (space = spaceId) =>
    prisma.spaceModelRoleChoice.findMany({
      where: { userId, spaceId: space, role: "main" },
      orderBy: { position: "asc" },
      select: { position: true, provider: true, modelId: true, thinkingLevel: true },
    });

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = asSystem(db.prisma);
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };
    const createdAt = new Date();
    await prisma.user.create({
      data: {
        id: userId,
        name: "Model Roles",
        email: `${userId}@rakazo.test`,
        emailVerified: false,
      },
    });
    await prisma.organization.create({
      data: { id: organizationId, name: "Model Roles", slug: organizationId, createdAt },
    });
    await prisma.member.create({
      data: { id: `${userId}-member`, organizationId, userId, role: "owner", createdAt },
    });
    for (const id of [spaceId, otherSpaceId]) {
      await prisma.space.create({
        data: { id, organizationId, name: id, createdByUserId: userId },
      });
      await prisma.spaceMember.create({
        data: { id: `${id}-member`, spaceId: id, organizationId, userId, createdAt },
      });
    }
    for (const [id, provider] of [
      [anthropic, "azure-openai-responses"],
      [compatible, "openai-compatible"],
    ] as const) {
      await prisma.secret.create({
        data: { id, userId, kind: "model", ciphertext: "fake-ciphertext" },
      });
      await prisma.userModelCredential.create({
        data: { id, userId, provider, label: provider, secretId: id },
      });
    }
  });

  beforeEach(async () => {
    await prisma.spaceModelRoleChoice.deleteMany({ where: { userId } });
    await prisma.userModelRoleChoice.deleteMany({ where: { userId } });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await close();
  });

  it("keeps blocked media destinations distinct from unset ones for routing", async () => {
    const target = { ...scope, scope: "account" as const };
    const primary = {
      provider: "openai-compatible",
      modelId: "lab/draw",
      credentialId: compatible,
    };
    await updateModelRole(prisma, target, "image", { primary });
    await updateModelRole(prisma, target, "video", { primary });
    const where = { id: organizationId };
    await prisma.organization.update({ where, data: { allowPersonalModels: false } });
    try {
      expect(await mediaModelPrimaries(prisma, scope)).toMatchObject({
        image: primary,
        video: primary,
      });
    } finally {
      await prisma.organization.update({ where, data: { allowPersonalModels: true } });
    }
  });

  it("does not reuse or erase a hidden connection when saving managed choices", async () => {
    const personal = { provider: "azure", modelId: "gpt-5", credentialId: anthropic };
    await updateModelRole(prisma, scope, "main", { backups: [personal] });
    const where = { id: organizationId };
    await prisma.organization.update({ where, data: { allowPersonalModels: false } });
    try {
      const primary = { provider: "azure", modelId: "gpt-5" };
      const saved = await updateModelRole(prisma, scope, "main", { primary, backups: [] });
      expect(saved.primary).not.toHaveProperty("credentialId");
      expect(saved.backups).toEqual([]);
      expect(await getModelRole(prisma, scope, "main")).toMatchObject({
        primary,
        backups: [personal],
      });
    } finally {
      await prisma.organization.update({ where, data: { allowPersonalModels: true } });
    }
  });

  it.each(["account", "space"] as const)(
    "persists distinct credit and personal routes in %s settings",
    async (targetScope) => {
      const target = { userId, spaceId, scope: targetScope };
      const primary = { provider: "azure", modelId: "gpt-5", creditOfferingId: "offering-example" };
      const personal = { provider: "azure", modelId: "gpt-5", credentialId: anthropic };
      await updateModelRole(prisma, target, "main", { primary, backups: [personal] });
      expect(await getModelRole(prisma, target, "main")).toMatchObject({
        primary,
        backups: [personal],
      });
      await updateModelRole(prisma, target, "main", {
        primary: {
          provider: "azure",
          modelId: "gpt-5",
          creditOfferingId: "offering-example",
          thinkingLevel: "high",
        },
      });
      expect(await getModelRole(prisma, target, "main")).toMatchObject({
        primary: { ...primary, thinkingLevel: "high" },
        backups: [personal],
      });
    },
  );

  it.each(["account", "space"] as const)(
    "clears an explicit credit choice for rollback in %s settings",
    async (targetScope) => {
      const target = { userId, spaceId, scope: targetScope };
      const primary = { provider: "azure", modelId: "gpt-5", creditOfferingId: "offering-example" };
      await updateModelRole(prisma, target, "main", { primary });
      await updateModelRole(prisma, target, "main", {
        primary: { provider: primary.provider, modelId: primary.modelId },
      });
      expect(
        (await getModelRole(prisma, target, "main")).primary?.creditOfferingId,
      ).toBeUndefined();
    },
  );

  it("writes the main model to the role table", async () => {
    await updateModelRole(prisma, scope, "main", {
      primary: { provider: "openai-compatible", modelId: "llama", thinkingLevel: "low" },
      backups: [{ provider: "azure-openai-responses", modelId: "gpt-5" }],
    });

    expect(await mainRows()).toEqual([
      { position: 0, provider: "openai-compatible", modelId: "llama", thinkingLevel: "low" },
      { position: 1, provider: "azure", modelId: "gpt-5", thinkingLevel: null },
    ]);
  });

  it("keeps the account's models apart from a Space's own copy", async () => {
    const account = { userId, spaceId, scope: "account" as const };
    await updateModelRole(prisma, account, "main", {
      primary: { provider: "azure", modelId: "gpt-5", thinkingLevel: "high" },
    });
    await updateModelRole(prisma, scope, "main", {
      primary: { provider: "openai-compatible", modelId: "llama" },
    });

    await expect(getModelRole(prisma, account, "main")).resolves.toEqual({
      primary: { provider: "azure", modelId: "gpt-5", thinkingLevel: "high" },
      backups: [],
    });
    await expect(
      getModelRole(prisma, { ...account, spaceId: otherSpaceId }, "main"),
    ).resolves.toMatchObject({ primary: { modelId: "gpt-5" } });
    await expect(getModelRole(prisma, scope, "main")).resolves.toMatchObject({
      primary: { modelId: "llama" },
    });
    expect(await mainRows(otherSpaceId)).toEqual([]);
  });

  it("rejects an explicit Space save after the override was turned off", async () => {
    await setSpaceSettingOverride(prisma, scope, "models", true);
    await setSpaceSettingOverride(prisma, scope, "models", false);

    await expect(
      updateModelRole(prisma, { ...scope, requireActiveOverride: true }, "main", {
        primary: { provider: "azure", modelId: "gpt-5" },
      }),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
    expect(await mainRows()).toEqual([]);
  });

  it("keeps a model's effort when the list is reordered", async () => {
    await updateModelRole(prisma, scope, "main", {
      primary: { provider: "azure", modelId: "gpt-5", thinkingLevel: "high" },
      backups: [{ provider: "openai-compatible", modelId: "llama" }],
    });
    await updateModelRole(prisma, scope, "main", {
      primary: { provider: "openai-compatible", modelId: "llama" },
      backups: [{ provider: "azure", modelId: "gpt-5" }],
    });

    await expect(getModelRole(prisma, scope, "main")).resolves.toEqual({
      primary: { provider: "openai-compatible", modelId: "llama" },
      backups: [{ provider: "azure", modelId: "gpt-5", thinkingLevel: "high" }],
    });
  });

  it("replaces a fallback in its current position after a reorder", async () => {
    const first = { provider: "azure", modelId: "first" };
    const second = { provider: "azure", modelId: "second" };
    const choice = { provider: "azure", modelId: "replacement" };
    await updateModelRole(prisma, scope, "main", { backups: [first, second] });
    const key = modelRoleChoiceKey(first);
    await updateModelRole(prisma, scope, "main", { backups: [second, first] });

    await expect(
      updateModelRole(prisma, scope, "main", { replaceFallback: { key, choice } }),
    ).resolves.toMatchObject({ backups: [second, choice] });
  });

  it("refuses a replacement already added as a fallback", async () => {
    const original = { provider: "azure", modelId: "original" };
    const choice = { provider: "azure", modelId: "replacement" };
    await updateModelRole(prisma, scope, "main", { backups: [original, choice] });

    await expect(
      updateModelRole(prisma, scope, "main", {
        replaceFallback: { key: modelRoleChoiceKey(original), choice },
      }),
    ).rejects.toMatchObject({ kind: "CONFLICT" });
    await expect(getModelRole(prisma, scope, "main")).resolves.toMatchObject({
      backups: [original, choice],
    });
  });

  it("replaces a provider-default fallback with its connected model", async () => {
    const original = { provider: "azure", modelId: "gpt-5", thinkingLevel: "high" as const };
    const connected = {
      provider: original.provider,
      modelId: original.modelId,
      credentialId: anthropic,
    };
    await updateModelRole(prisma, scope, "main", { backups: [original] });

    await expect(
      updateModelRole(prisma, scope, "main", {
        replaceFallback: { key: modelRoleChoiceKey(original), choice: connected },
      }),
    ).resolves.toMatchObject({ backups: [{ ...connected, thinkingLevel: "high" }] });
  });
});
