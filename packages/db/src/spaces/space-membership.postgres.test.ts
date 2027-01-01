import { ClientError } from "@rakazo/core";
import { afterAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "../database/client.js";
import { createDb } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";
import {
  isSpaceMember,
  ownerStillActive,
  requireSpaceMember,
  spaceMemberRole,
} from "./space-members.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("default Space membership trigger (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}`;
  const userId = `trigger-user-${suffix}`;
  const organizationId = `trigger-organization-${suffix}`;
  const spaceId = `trigger-space-${suffix}`;
  let prisma: PrismaClient;
  let close: () => Promise<void>;

  afterAll(async () => {
    if (!prisma) return;
    await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await close();
  });

  it("adds a new organization member to its default Space", async () => {
    const db = createDb(databaseUrl!);
    prisma = db.prisma;
    close = async () => {
      await db.prisma.$disconnect();
      await db.pool.end();
    };

    const createdAt = new Date();
    await prisma.user.create({
      data: {
        id: userId,
        name: "Trigger Test User",
        email: `${userId}@rakazo.test`,
        emailVerified: false,
      },
    });
    await prisma.organization.create({
      data: {
        id: organizationId,
        name: "Trigger Test Organization",
        slug: organizationId,
        createdAt,
      },
    });
    await prisma.space.create({
      data: {
        id: spaceId,
        organizationId,
        name: "General",
        isDefault: true,
        createdByUserId: userId,
      },
    });

    const memberId = `trigger-member-${suffix}`;
    await prisma.member.create({
      data: {
        id: memberId,
        organizationId,
        userId,
        role: "member",
        createdAt,
      },
    });

    const membership = await prisma.spaceMember.findUnique({
      where: { spaceId_userId: { spaceId, userId } },
    });
    expect(membership).toMatchObject({
      id: `default-space-member:${memberId}`,
      spaceId,
      organizationId,
      userId,
      role: "member",
    });

    const botId = `trigger-bot-${suffix}`;
    await runAsSystem("test space membership helpers", async () => {
      await prisma.bot.create({
        data: {
          id: botId,
          spaceId,
          userId,
          name: "Helper",
          color: "#000000",
        },
      });

      await expect(isSpaceMember(prisma, { spaceId, userId })).resolves.toBe(true);
      await expect(spaceMemberRole(prisma, { spaceId, userId })).resolves.toBe("member");
      await expect(requireSpaceMember(prisma, { spaceId, userId })).resolves.toBeUndefined();
      await expect(
        ownerStillActive(prisma, { spaceId, userId, botId }, { ownBot: true }),
      ).resolves.toBe(true);

      // Spaces marked for deletion are excluded by default unless opted in.
      await prisma.space.update({
        where: { id: spaceId },
        data: { deletingAt: new Date() },
      });
      await expect(isSpaceMember(prisma, { spaceId, userId })).resolves.toBe(false);
      await expect(
        isSpaceMember(prisma, { spaceId, userId }, { includeDeleting: true }),
      ).resolves.toBe(true);
      await expect(requireSpaceMember(prisma, { spaceId, userId })).rejects.toBeInstanceOf(
        ClientError,
      );
      await expect(ownerStillActive(prisma, { spaceId, userId, botId })).resolves.toBe(false);

      // Restoring deletion and archiving the bot still fails ownerStillActive.
      await prisma.space.update({
        where: { id: spaceId },
        data: { deletingAt: null },
      });
      await prisma.bot.update({
        where: { id: botId },
        data: { archivedAt: new Date() },
      });
      await expect(isSpaceMember(prisma, { spaceId, userId })).resolves.toBe(true);
      await expect(ownerStillActive(prisma, { spaceId, userId, botId })).resolves.toBe(false);
    });
  });
});
