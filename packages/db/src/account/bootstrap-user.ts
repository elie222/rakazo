import { randomBytes } from "node:crypto";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import { contentEncryptionOf } from "../encryption/content-encryption.js";

type OrganizationClient = Pick<
  PrismaClient,
  | "organization"
  | "member"
  | "space"
  | "spaceMember"
  | "spaceKey"
  | "memoryDocument"
  | "notificationPreference"
>;

function newId(): string {
  return randomBytes(16).toString("hex");
}

// Initial keys commit with the Space. Keep the ordinary database budget in
// addition to the remote provider's deadline for each sequential wrap.
export function spaceCreationOptions(db: PrismaClient, count = 1, baseTimeoutMs = 5_000) {
  const ring = contentEncryptionOf(db)?.ring;
  const deadline = ring?.encryptWrites && ring.provider.wrapTimeoutMs;
  return { timeout: baseTimeoutMs + (deadline ? count * deadline : 0) };
}

export async function seedSpaceMemory(
  db: Pick<PrismaClient, "memoryDocument" | "spaceKey">,
  input: { spaceId: string; userId: string; content: string },
  newSpace: boolean,
) {
  const write = () =>
    db.memoryDocument.createMany({
      data: { ...input, scope: "user", path: "MEMORY.md" },
      skipDuplicates: true,
    });
  const ring = contentEncryptionOf(db)?.ring;
  if (!newSpace || !ring?.encryptWrites) return write();
  return ring.withInitialKey(
    input.spaceId,
    (data) => db.spaceKey.createMany({ data, skipDuplicates: true }),
    write,
  );
}

/**
 * An organization owned by `userId`, with a default Space of the same id and name. Each step
 * joins an existing row instead of failing, so a concurrent call with the same slug converges.
 * Returns the organization's id, which is also its default Space's.
 */
export async function createOrganizationWithDefaultSpace(
  prisma: OrganizationClient,
  input: { userId: string; orgId: string; name: string; slug: string },
): Promise<string> {
  const { userId, name, slug } = input;
  // A duplicate INSERT aborts an enclosing transaction even if caught in JavaScript.
  // Skip existing rows so an interrupted first sign-in can finish its workspace.
  const created = await prisma.organization.createMany({
    data: { id: input.orgId, name, slug, createdAt: new Date() },
    skipDuplicates: true,
  });
  const orgId = created.count
    ? input.orgId
    : (await prisma.organization.findUniqueOrThrow({ where: { slug } })).id;
  await prisma.member.createMany({
    data: { id: newId(), organizationId: orgId, userId, role: "owner", createdAt: new Date() },
    skipDuplicates: true,
  });
  const space = await prisma.space.createMany({
    data: {
      id: orgId,
      organizationId: orgId,
      name,
      isDefault: true,
      createdByUserId: userId,
      createdAt: new Date(),
    },
    skipDuplicates: true,
  });
  await prisma.spaceMember.createMany({
    data: {
      id: newId(),
      spaceId: orgId,
      organizationId: orgId,
      userId,
      role: "owner",
      createdAt: new Date(),
    },
    skipDuplicates: true,
  });
  const hasMemory = await prisma.memoryDocument.findFirst({
    where: { spaceId: orgId, userId, scope: "user", path: "MEMORY.md" },
  });
  if (!hasMemory) {
    await seedSpaceMemory(
      prisma,
      {
        spaceId: orgId,
        userId,
        content: "# Space memory\n\nPreferences and context kept within this space live here.\n",
      },
      space.count > 0,
    );
  }
  await prisma.notificationPreference.createMany({
    data: { spaceId: orgId, userId },
    skipDuplicates: true,
  });
  return orgId;
}

export function personalOrganizationSlug(userId: string): string {
  return `user-${userId.slice(0, 12)}`;
}

/** Provision a personal workspace. Signup never grants deployment administration. */
export async function bootstrapUserSpace(
  prisma: OrganizationClient & Pick<PrismaClient, "deploymentSettings">,
  user: { id: string },
): Promise<{ spaceId: string }> {
  // Concurrent bootstraps for the same user (e.g. overlapping first phone inbounds) share the slug.
  const spaceId = await createOrganizationWithDefaultSpace(prisma, {
    userId: user.id,
    orgId: newId(),
    name: "Personal",
    slug: personalOrganizationSlug(user.id),
  });
  await prisma.deploymentSettings.upsert({
    where: { id: "default" },
    create: { id: "default" },
    update: {},
  });
  return { spaceId };
}

export class AccountDeactivatedError extends ClientError {
  constructor() {
    super("FORBIDDEN", "This account is deactivated", "ACCOUNT_DEACTIVATED");
    this.name = "AccountDeactivatedError";
  }
}

export class AccountBeingDeletedError extends ClientError {
  constructor() {
    super("CONFLICT", "Your account is being deleted", "ACCOUNT_BEING_DELETED");
    this.name = "AccountBeingDeletedError";
  }
}

/** A transaction holds this through setup. Deletion takes it once after acquiring its lease
 * so even a setup that found no lease row finishes before deletion chooses its Spaces. */
export async function waitForWorkspaceSetup(db: Pick<PrismaClient, "$queryRaw">, userId: string) {
  await db.$queryRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`account-setup:${userId}`}, 0))::text AS "lock"
  `;
}

export async function lockWorkspaceSetup(tx: Prisma.TransactionClient, userId: string) {
  await waitForWorkspaceSetup(tx, userId);
  const [available] = await tx.$queryRaw<Array<{ deactivatedAt: Date | null }>>`
    SELECT "deactivatedAt" FROM "user"
    WHERE id = ${userId} AND NOT "accountTeardownStarted"
      AND NOT EXISTS (
        SELECT 1 FROM "leases"
        WHERE key = ${`account-deletion:${userId}`} AND "expiresAt" > clock_timestamp()
        FOR SHARE
      )
    FOR SHARE
  `;
  if (!available) throw new AccountBeingDeletedError();
  return available;
}

/** The ordinary sign-in and directory enrollment paths must agree which one ran first. */
export async function bootstrapSessionSpace(prisma: PrismaClient, user: { id: string }) {
  return withTransactionRetry(() =>
    prisma.$transaction(
      async (tx) => {
        const account = await lockWorkspaceSetup(tx, user.id);
        if (account.deactivatedAt) throw new AccountDeactivatedError();
        const membership = await tx.spaceMember.findFirst({
          where: { userId: user.id, space: { deletingAt: null } },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: { spaceId: true },
        });
        return membership ?? bootstrapUserSpace(tx, user);
      },
      {
        ...spaceCreationOptions(prisma),
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    ),
  );
}
