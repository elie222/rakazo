import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { bootstrapUserSpace, createOrganizationWithDefaultSpace } from "./bootstrap-user.js";

function makePrisma(settings: { id: string; ownerUserId: string | null } | null) {
  const create = () => vi.fn(async (_input: { data: Record<string, unknown> }) => ({ count: 1 }));
  const prisma = {
    organization: {
      createMany: create(),
      findUniqueOrThrow: vi.fn(async () => {
        throw new Error("not found");
      }),
    },
    member: { createMany: create() },
    space: { createMany: create() },
    spaceMember: { createMany: create() },
    deploymentSettings: {
      findUnique: vi.fn(async () => settings),
      create: create(),
      update: create(),
      upsert: vi.fn(
        async (_input: { create: Record<string, unknown>; update: Record<string, unknown> }) =>
          settings ?? { id: "default" },
      ),
      updateMany: vi.fn(async () => ({ count: settings && !settings.ownerUserId ? 1 : 0 })),
    },
    memoryDocument: { findFirst: vi.fn(async () => null), createMany: create() },
    notificationPreference: { createMany: create() },
  };
  return prisma;
}

describe("bootstrapUserSpace", () => {
  it("creates a personal organization with a default workspace", async () => {
    const prisma = makePrisma({ id: "default", ownerUserId: "user-1" });
    const result = await bootstrapUserSpace(prisma as unknown as PrismaClient, { id: "user-1" });

    expect(prisma.organization.createMany).toHaveBeenCalledTimes(1);
    const orgData = prisma.organization.createMany.mock.calls[0]![0].data;
    expect(orgData.name).toBe("Personal");
    expect(orgData.slug).toBe("user-user-1".slice(0, 16));
    expect(result.spaceId).toBe(orgData.id);

    const memberData = prisma.member.createMany.mock.calls[0]![0].data;
    expect(memberData.organizationId).toBe(orgData.id);
    expect(memberData.userId).toBe("user-1");
    expect(memberData.role).toBe("owner");

    const spaceData = prisma.space.createMany.mock.calls[0]![0].data;
    expect(spaceData).toEqual(
      expect.objectContaining({
        id: orgData.id,
        organizationId: orgData.id,
        name: "Personal",
      }),
    );
    const spaceMemberData = prisma.spaceMember.createMany.mock.calls[0]![0].data;
    expect(spaceMemberData).toEqual(
      expect.objectContaining({
        spaceId: orgData.id,
        organizationId: orgData.id,
        userId: "user-1",
      }),
    );
  });

  it.each([null, "user-0"])(
    "never claims admin rights, even with stored owner %s",
    async (ownerUserId) => {
      const prisma = makePrisma({ id: "default", ownerUserId });
      await bootstrapUserSpace(prisma as unknown as PrismaClient, { id: "user-1" });
      expect(prisma.deploymentSettings.upsert.mock.calls[0]![0].update).toEqual({});
      expect(prisma.deploymentSettings.updateMany).not.toHaveBeenCalled();
    },
  );

  it("creates the user memory document and notification preference in the new workspace", async () => {
    const prisma = makePrisma({ id: "default", ownerUserId: "user-1" });
    const { spaceId } = await bootstrapUserSpace(prisma as unknown as PrismaClient, {
      id: "user-1",
    });

    const memoryData = prisma.memoryDocument.createMany.mock.calls[0]![0].data;
    expect(memoryData.spaceId).toBe(spaceId);
    expect(memoryData.userId).toBe("user-1");
    expect(memoryData.scope).toBe("user");
    expect(memoryData.path).toBe("MEMORY.md");

    const prefData = prisma.notificationPreference.createMany.mock.calls[0]![0].data;
    expect(prefData.spaceId).toBe(spaceId);
    expect(prefData.userId).toBe("user-1");
  });
});

describe("createOrganizationWithDefaultSpace", () => {
  it("names the default Space after the organization and gives it the organization's id", async () => {
    const prisma = makePrisma(null);
    const id = await createOrganizationWithDefaultSpace(prisma as unknown as PrismaClient, {
      userId: "user-1",
      orgId: "org-work",
      name: "Work",
      slug: "org-random",
    });

    expect(id).toBe("org-work");
    expect(prisma.organization.createMany.mock.calls[0]![0].data).toMatchObject({
      id: "org-work",
      name: "Work",
      slug: "org-random",
    });
    expect(prisma.space.createMany.mock.calls[0]![0].data).toMatchObject({
      id: "org-work",
      organizationId: "org-work",
      name: "Work",
      isDefault: true,
    });
    expect(prisma.memoryDocument.createMany).toHaveBeenCalledOnce();
    expect(prisma.notificationPreference.createMany).toHaveBeenCalledOnce();
    expect(prisma.deploymentSettings.upsert).not.toHaveBeenCalled();
  });
});
