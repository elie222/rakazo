import type { RealtimeFanout, SandboxProvider } from "@rakazo/adapter-kit";
import {
  sandboxDisplayedHourMicros,
  sandboxHourlyCostMicros,
  sandboxKindsWhere,
} from "@rakazo/adapters";
import type {
  Actor,
  CloudComputers,
  ComputerSize,
  ComputerSizeSetting,
  SettingsScope,
} from "@rakazo/contracts";
import { ComputerSizeSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  allowedComputerSizes,
  COMPUTER_SIZE_PLAN_SELECT,
  chosenComputerSize,
  effectiveComputerSize,
  publishOrganizationChange,
  runAsSystem,
  sandboxAllowancePlan,
  sandboxRunHoursByComputer,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

const sizedKinds = () => sandboxKindsWhere((capabilities) => capabilities.sizedUsage === true);

async function planSizes(prisma: PrismaClient, organizationId: string) {
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: COMPUTER_SIZE_PLAN_SELECT,
  });
  return allowedComputerSizes(organization);
}

const savedSizeOf = (stored: string) => ComputerSizeSchema.catch("standard").parse(stored);

/** A size saved for an account or Space. One no longer offered reads as never chosen, and says so. */
function storedChoice(stored: string | null, column: string): ComputerSize | null {
  if (stored === null) return null;
  const size = ComputerSizeSchema.safeParse(stored);
  if (size.success) return size.data;
  getLogger().warn("unknown saved computer size", { column, stored });
  return null;
}

/**
 * A saved account or Space size as the choice to show. A size a covered computer kept for itself
 * still wins at start, so while one is kept the setting shows it and reads as unchosen: picking
 * any size then saves and clears it.
 */
function sizeSetting(
  saved: ComputerSize | null,
  kept: ComputerSize | undefined,
  available: ComputerSize[],
  canManage: boolean,
): ComputerSizeSetting {
  const shown = kept ?? saved;
  return {
    savedSize: kept ? null : saved,
    size: shown && effectiveComputerSize(shown, available),
    available,
    canManage,
  };
}

/** The Space's sized computers; a private one shows only while its bot does. */
// compat-shim(after v0.16.0): see cloudComputers.list.
async function readCloudComputers(
  prisma: PrismaClient,
  organizationId: string,
  spaceId: string,
  canManage: boolean,
): Promise<CloudComputers> {
  const [available, computers] = await Promise.all([
    planSizes(prisma, organizationId),
    prisma.computer.findMany({
      where: { spaceId, space: { organizationId }, kind: { in: sizedKinds() } },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        scope: true,
        size: true,
        userId: true,
        space: { select: { computerSize: true } },
        bots: {
          where: { archivedAt: null },
          orderBy: { createdAt: "asc" },
          take: 1,
          select: { name: true },
        },
      },
    }),
  ]);
  const owners = await prisma.user.findMany({
    where: { id: { in: [...new Set(computers.map(({ userId }) => userId))] } },
    select: { id: true, computerSize: true },
  });
  const ownerSizes = new Map(owners.map(({ id, computerSize }) => [id, computerSize]));
  return {
    computers: computers.flatMap(
      ({ id, scope, bots, ...computer }): CloudComputers["computers"] => {
        // What the computer starts at, whether its own size, its Space's or its owner's sets it.
        const size = chosenComputerSize({
          size: computer.size,
          spaceSize: computer.space.computerSize,
          ownerSize: ownerSizes.get(computer.userId),
        });
        const shown = {
          id,
          size: effectiveComputerSize(size, available),
          savedSize: savedSizeOf(size),
        };
        if (scope !== "dedicated") return [{ ...shown, scope: "team" as const, botName: null }];
        const botName = bots[0]?.name;
        return botName ? [{ ...shown, scope: "dedicated" as const, botName }] : [];
      },
    ),
    available,
    canManage,
  };
}

// compat-shim(after v0.16.0): see cloudComputers.setSize.
async function saveCloudComputerSize(
  prisma: PrismaClient,
  organizationId: string,
  spaceId: string,
  computerId: string,
  size: ComputerSize,
): Promise<void> {
  if (!(await planSizes(prisma, organizationId)).includes(size))
    throw new ClientError("BAD_REQUEST", "Your plan does not include this computer size");
  const computer = await prisma.computer.findFirst({
    where: { id: computerId, spaceId, space: { organizationId }, kind: { in: sizedKinds() } },
    select: { userId: true, space: { select: { computerSize: true } } },
  });
  if (!computer) throw new ClientError("NOT_FOUND", "Computer not found");
  if (size === "standard") {
    // A computer's own Standard reads as no choice, so it cannot hold one below a larger default.
    const owner = await prisma.user.findUnique({
      where: { id: computer.userId },
      select: { computerSize: true },
    });
    const follows = chosenComputerSize({
      size,
      spaceSize: computer.space.computerSize,
      ownerSize: owner?.computerSize,
    });
    if (follows !== "standard")
      throw new ClientError("CONFLICT", "Choose this size in Settings › Computers");
  }
  await prisma.computer.update({ where: { id: computerId }, data: { size } });
}

/** The sized computers kept for the user in Spaces they still belong to, across all of them. */
const accountComputers = (userId: string, space: { computerSize?: null } = {}) => ({
  userId,
  kind: { in: sizedKinds() },
  space: { memberships: { some: { userId } }, ...space },
});

/** The organizations that run a computer the account's size covers. */
async function accountOrganizationIds(prisma: PrismaClient, userId: string): Promise<string[]> {
  const computers = await accountComputerRows(prisma, userId);
  return [...new Set(computers.map(({ space }) => space.organizationId))];
}

function accountComputerRows(prisma: PrismaClient, userId: string) {
  return runAsSystem("read the computers an account's size covers", () =>
    prisma.computer.findMany({
      where: accountComputers(userId),
      select: { size: true, space: { select: { organizationId: true, computerSize: true } } },
    }),
  );
}

/** The largest size one of these computers kept for itself, which still wins where it applies. */
function largestKept(computers: readonly { size: string }[]): ComputerSize | undefined {
  return ComputerSizeSchema.options.findLast((size) =>
    computers.some((computer) => computer.size === size && size !== "standard"),
  );
}

/**
 * The size the user's bots' computers start at in every Space that sets none of its own. The
 * choices are what the plan behind any of those computers allows; each still runs within its own.
 */
async function readAccountComputerSize(
  prisma: PrismaClient,
  userId: string,
): Promise<ComputerSizeSetting | null> {
  const [user, computers] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { computerSize: true } }),
    accountComputerRows(prisma, userId),
  ]);
  if (!user || computers.length === 0) return null;
  const organizations = await prisma.organization.findMany({
    where: { id: { in: [...new Set(computers.map(({ space }) => space.organizationId))] } },
    select: COMPUTER_SIZE_PLAN_SELECT,
  });
  // Plans allow every size up to their largest, so the longest list holds all the others.
  const available = organizations
    .map((organization) => allowedComputerSizes(organization))
    .reduce((widest, sizes) => (sizes.length > widest.length ? sizes : widest), ["standard"]);
  const setting = sizeSetting(
    storedChoice(user.computerSize, "user.computerSize"),
    largestKept(computers.filter(({ space }) => space.computerSize === null)),
    available,
    true,
  );
  // An account always has a size; never chosen, it is Standard.
  return { ...setting, size: setting.size ?? effectiveComputerSize("standard", available) };
}

/** The size this Space's computers start at instead of their owners' own; null follows them. */
async function readSpaceComputerSize(
  prisma: PrismaClient,
  organizationId: string,
  spaceId: string,
  canManage: boolean,
): Promise<ComputerSizeSetting | null> {
  const [available, space, computers] = await Promise.all([
    planSizes(prisma, organizationId),
    prisma.space.findFirst({
      where: { id: spaceId, organizationId },
      select: { computerSize: true },
    }),
    prisma.computer.findMany({
      where: { spaceId, kind: { in: sizedKinds() } },
      select: { size: true },
    }),
  ]);
  if (!space || computers.length === 0) return null;
  return sizeSetting(
    storedChoice(space.computerSize, "spaces.computerSize"),
    largestKept(computers),
    available,
    canManage,
  );
}

/**
 * Saves the account's size. Computers it covers drop a size chosen for them alone, so from their
 * next start they follow it.
 */
async function saveAccountComputerSize(
  prisma: PrismaClient,
  userId: string,
  size: ComputerSize,
): Promise<string[]> {
  const current = await readAccountComputerSize(prisma, userId);
  if (!current) throw new ClientError("NOT_FOUND", "No computer to size");
  if (!current.available.includes(size))
    throw new ClientError("BAD_REQUEST", "Your plan does not include this computer size");
  await runAsSystem("size the computers an account covers", () =>
    prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { computerSize: size } });
      await tx.computer.updateMany({
        where: accountComputers(userId, { computerSize: null }),
        data: { size: "standard" },
      });
    }),
  );
  return accountOrganizationIds(prisma, userId);
}

/** Saves the Space's size, or with null returns it to its members' own. */
async function saveSpaceComputerSize(
  prisma: PrismaClient,
  organizationId: string,
  spaceId: string,
  size: ComputerSize | null,
): Promise<void> {
  if (size && !(await planSizes(prisma, organizationId)).includes(size))
    throw new ClientError("BAD_REQUEST", "Your plan does not include this computer size");
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.space.updateMany({
      where: { id: spaceId, organizationId },
      data: { computerSize: size },
    });
    if (count === 0) throw new ClientError("NOT_FOUND", "Space not found");
    await tx.computer.updateMany({
      where: { spaceId, kind: { in: sizedKinds() } },
      data: { size: "standard" },
    });
  });
}

type MemberOrganization = (actor: Actor) => Promise<{ organizationId: string; isOwner: boolean }>;

export type ComputerSizes = ReturnType<typeof createComputerSizes>;

/** Size choices, where a plan prices sizes and the computer provider offers more than one. */
export function createComputerSizes(deps: {
  prisma: PrismaClient;
  realtime: RealtimeFanout | undefined;
  sizable: () => boolean;
  organization: MemberOrganization;
  /** The actor's organization, refused unless they manage its billing. */
  managedOrganization: MemberOrganization;
}) {
  const { prisma, realtime, sizable, organization, managedOrganization } = deps;
  const unavailable = () => new ClientError("NOT_FOUND", "Computer size settings are unavailable");
  return {
    // compat-shim(after v0.16.0): with readCloudComputers, for apps that size each computer.
    /** Null where sizes cannot be chosen. */
    async cloudComputers(actor: Actor): Promise<CloudComputers | null> {
      if (!sizable()) return null;
      const { organizationId, isOwner } = await organization(actor);
      return readCloudComputers(prisma, organizationId, actor.spaceId, isOwner);
    },

    // compat-shim(after v0.16.0): with saveCloudComputerSize, for apps that size each computer.
    async setComputerSize(actor: Actor, computerId: string, size: ComputerSize): Promise<void> {
      const { organizationId } = await managedOrganization(actor);
      if (!sizable()) throw unavailable();
      await saveCloudComputerSize(prisma, organizationId, actor.spaceId, computerId, size);
      await publishOrganizationChange(prisma, realtime, organizationId);
    },

    /** Null where sizes cannot be chosen, or nothing the scope covers can be sized. */
    async computerSizeSetting(
      actor: Actor,
      scope: SettingsScope,
    ): Promise<ComputerSizeSetting | null> {
      if (!sizable()) return null;
      if (scope === "account") return readAccountComputerSize(prisma, actor.userId);
      const { organizationId, isOwner } = await organization(actor);
      return readSpaceComputerSize(prisma, organizationId, actor.spaceId, isOwner);
    },

    async saveComputerSizeSetting(
      actor: Actor,
      scope: SettingsScope,
      size: ComputerSize | null,
    ): Promise<void> {
      if (!sizable()) throw unavailable();
      if (scope === "account") {
        if (!size) throw new ClientError("BAD_REQUEST", "Choose a computer size");
        // Members share these computers, and their apps show each one's size.
        const organizationIds = await saveAccountComputerSize(prisma, actor.userId, size);
        await Promise.all(
          organizationIds.map((id) =>
            publishOrganizationChange(prisma, realtime, id, [actor.userId]),
          ),
        );
        return;
      }
      const { organizationId } = await managedOrganization(actor);
      await saveSpaceComputerSize(prisma, organizationId, actor.spaceId, size);
      await publishOrganizationChange(prisma, realtime, organizationId);
    },
  };
}

export async function readComputerUsage(
  prisma: PrismaClient,
  sandbox: SandboxProvider,
  organizationId: string,
  spaceId: string,
) {
  const now = new Date();
  const plan = await sandboxAllowancePlan(prisma, organizationId, now);
  if (!plan) return { computers: [], otherHours: 0 };

  const runs = await sandboxRunHoursByComputer(prisma, organizationId, plan.since, now);
  const hoursByComputer = new Map<string, number>();
  const unit = sandboxDisplayedHourMicros(sandbox);
  for (const run of runs) {
    const { computerId, hours } = run;
    const used = (hours * sandboxHourlyCostMicros(sandbox, run)) / unit;
    if (used > 0) hoursByComputer.set(computerId, (hoursByComputer.get(computerId) ?? 0) + used);
  }
  const visible = await prisma.computer.findMany({
    where: { id: { in: [...hoursByComputer.keys()] }, spaceId },
    select: {
      id: true,
      scope: true,
      bots: {
        where: { archivedAt: null },
        orderBy: { createdAt: "asc" },
        take: 1,
        select: { name: true },
      },
    },
  });
  const computers = visible.map(({ id, scope, bots }) => {
    const hours = hoursByComputer.get(id) ?? 0;
    hoursByComputer.delete(id);
    return scope === "dedicated"
      ? { id, scope: "dedicated" as const, botName: bots[0]?.name ?? null, hours }
      : { id, scope: "team" as const, botName: null, hours };
  });
  // The allowance spans the organization. Only name computers in the current Space.
  return {
    computers: computers.sort((a, b) => b.hours - a.hours),
    otherHours: [...hoursByComputer.values()].reduce((sum, hours) => sum + hours, 0),
  };
}
