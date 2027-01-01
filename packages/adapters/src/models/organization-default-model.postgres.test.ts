import type { PrismaClient } from "@rakazo/db";
import { asSystem, createDb, runAsTenant, updateModelRole } from "@rakazo/db";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveMemberMainModel, selectedOrganizationModelConnection } from "./model-roles.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = process.env.VERIFY_DATABASE === "1" && Boolean(databaseUrl);

describe.skipIf(!enabled)("a shared model nobody chose (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const organizationId = `default-model-org-${suffix}`;
  const spaceId = `default-model-space-${suffix}`;
  const userId = `default-model-member-${suffix}`;
  const guestId = `default-model-guest-${suffix}`;
  const oldest = `default-model-oldest-${suffix}`;
  const newer = `default-model-newer-${suffix}`;
  const scope = { userId, spaceId };
  const membership = { spaceId_userId: scope };
  let prisma: PrismaClient;
  let system: PrismaClient;
  let close: () => Promise<void>;

  const mainModel = (who = scope, requested?: "account") =>
    runAsTenant(who, () =>
      resolveMemberMainModel({ prisma, secretStore: { load: vi.fn() } }, who, requested),
    );
  /** Whether a run may open this shared model's key, as it checks right before the call. */
  const opens = (id: string, modelId: string) =>
    runAsTenant(scope, async () =>
      Boolean(
        await selectedOrganizationModelConnection(
          prisma,
          scope,
          `organization:${id}`,
          "groq",
          modelId,
        ),
      ),
    );
  const share = (id: string, provider: string, modelId: string, createdAt: Date) =>
    system.organizationModelConnection.create({
      data: {
        id,
        organizationId,
        provider,
        modelId,
        label: modelId,
        secretId: "fixture",
        ciphertext: "sealed",
        createdAt,
      },
    });
  const select = (id: string | null, modelId: string | null) =>
    system.spaceMember.update({
      where: membership,
      data: {
        organizationModelConnectionId: id,
        organizationModelProvider: id && "groq",
        organizationModelId: modelId,
      },
    });

  beforeAll(async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    system = asSystem(prisma);
    close = async () => {
      await prisma.$disconnect();
      await db.pool.end();
    };
    const createdAt = new Date();
    await system.organization.create({
      data: { id: organizationId, name: "Team", slug: organizationId, createdAt },
    });
    await system.space.create({
      data: { id: spaceId, organizationId, name: "Team", isDefault: true },
    });
    for (const [id, role] of [
      [userId, "member"],
      [guestId, "guest"],
    ] as const) {
      await system.user.create({
        data: { id, name: role, email: `${id}@rakazo.test`, emailVerified: false },
      });
      await system.member.create({
        data: { id: `${id}-m`, organizationId, userId: id, role, createdAt },
      });
      await system.spaceMember.upsert({
        where: { spaceId_userId: { spaceId, userId: id } },
        create: { id: `${id}-s`, organizationId, spaceId, userId: id, createdAt },
        update: {},
      });
    }
  });

  beforeEach(async () => {
    // The server has no model of its own.
    for (const name of ["OPENROUTER_API_KEY", "PI_DEFAULT_PROVIDER", "PI_DEFAULT_MODEL"])
      vi.stubEnv(name, "");
    await share(newer, "groq", "newer-model", new Date("2026-02-01"));
    await share(oldest, "groq", "oldest-model", new Date("2026-01-01"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await system.organizationModelConnection.deleteMany({ where: { organizationId } });
    await system.userModelRoleChoice.deleteMany({ where: { userId } });
    await select(null, null);
  });

  afterAll(async () => {
    if (!prisma) return;
    await system.organization.deleteMany({ where: { id: organizationId } });
    await system.user.deleteMany({ where: { id: { in: [userId, guestId] } } });
    await close();
  });

  it("runs the oldest one, opens only its key and saves no choice", async () => {
    expect(await mainModel()).toEqual({
      provider: "groq",
      modelId: "oldest-model",
      credential: null,
      organizationConnectionId: oldest,
    });
    expect(await opens(oldest, "oldest-model")).toBe(true);
    expect(await opens(newer, "newer-model")).toBe(false);
    expect(await system.spaceMember.findUnique({ where: membership })).toMatchObject({
      organizationModelConnectionId: null,
    });
    // The account's own settings belong to every organization, so they never show it.
    expect(await mainModel(scope, "account")).toBeNull();
  });

  it("stays out of a guest's reach and ends when nothing is shared", async () => {
    expect(await mainModel({ userId: guestId, spaceId })).toBeNull();
    await system.organizationModelConnection.deleteMany({ where: { organizationId } });
    expect(await mainModel()).toBeNull();
  });

  it("never replaces a choice, even one that is no longer available", async () => {
    await select(newer, "newer-model");
    expect(await mainModel()).toMatchObject({ organizationConnectionId: newer });
    await system.organizationModelConnection.delete({ where: { id: newer } });
    expect(await mainModel()).toMatchObject({ organizationConnectionId: newer });
    expect(await opens(oldest, "oldest-model")).toBe(false);

    await select(null, null);
    // A saved model whose connection is gone.
    await updateModelRole(system, { ...scope, scope: "account" }, "main", {
      primary: { provider: "openrouter", modelId: "example/own" },
    });
    expect(await mainModel()).toMatchObject({ modelId: "example/own", credential: null });
    expect(await opens(oldest, "oldest-model")).toBe(false);
  });

  it("replaces an own model the organization no longer allows", async () => {
    const credentialId = `default-model-own-${suffix}`;
    await system.secret.create({
      data: { id: credentialId, userId, kind: "model", ciphertext: "sealed" },
    });
    await system.userModelCredential.create({
      data: {
        id: credentialId,
        userId,
        provider: "openrouter",
        label: "Own",
        secretId: credentialId,
      },
    });
    await updateModelRole(system, { ...scope, scope: "account" }, "main", {
      primary: { provider: "openrouter", modelId: "example/own", credentialId },
    });
    expect(await mainModel()).toMatchObject({ modelId: "example/own" });
    const where = { id: organizationId };
    await system.organization.update({ where, data: { allowPersonalModels: false } });
    try {
      expect(await mainModel()).toMatchObject({ organizationConnectionId: oldest });
      expect(await opens(oldest, "oldest-model")).toBe(true);
    } finally {
      await system.organization.update({ where, data: { allowPersonalModels: true } });
    }
  });

  it("leaves a member on the server's own model", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "fake-key");
    expect(await mainModel()).toBeNull();
    expect(await opens(oldest, "oldest-model")).toBe(false);
  });

  it("leaves a member on the model an admin set for the server", async () => {
    const saved = {
      deploymentModelProvider: "anthropic",
      deploymentModelId: "claude-sonnet-5",
      deploymentModelCredentialCipher: "sealed",
    };
    const where = { id: "default" };
    const before = await system.deploymentSettings.findUnique({ where });
    await system.deploymentSettings.upsert({
      where,
      create: { ...where, ...saved },
      update: saved,
    });
    try {
      expect(await mainModel()).toBeNull();
      expect(await opens(oldest, "oldest-model")).toBe(false);
    } finally {
      await system.deploymentSettings.update({
        where,
        data: {
          deploymentModelProvider: before?.deploymentModelProvider ?? null,
          deploymentModelId: before?.deploymentModelId ?? null,
          deploymentModelCredentialCipher: before?.deploymentModelCredentialCipher ?? null,
        },
      });
    }
  });

  it("stays off for a member who has only fallbacks", async () => {
    await updateModelRole(system, { ...scope, scope: "account" }, "main", {
      backups: [{ provider: "openrouter", modelId: "example/fallback" }],
    });
    expect(await mainModel()).toBeNull();
    expect(await opens(oldest, "oldest-model")).toBe(false);
  });

  it("skips a provider the server does not allow", async () => {
    await share(`${oldest}-refused`, "anthropic", "refused-model", new Date("2025-01-01"));
    vi.stubEnv("RAKAZO_MODEL_PROVIDER_ALLOWLIST", "groq");
    expect(await mainModel()).toMatchObject({ organizationConnectionId: oldest });
  });
});
