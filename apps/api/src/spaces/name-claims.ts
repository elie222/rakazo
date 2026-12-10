import { ORPCError } from "@orpc/server";
import { lockMcpOAuthMaterial } from "@rakazo/adapters";
import type { AccountItem, Actor, AvailabilityKind, SpaceAvailability } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  AVAILABILITY_SELECT,
  assertNameFreeWhereAvailable,
  availableInSpace,
  isUniqueViolation,
  lockOwner,
  runAsSystem,
  runAsSystemInTransaction,
  spaceAvailability,
} from "@rakazo/db";

/** What a user adds themselves follows them into every space; see VISION.md. */
export function userAddedAvailability(actor: Pick<Actor, "spaceId">): SpaceAvailability {
  return { allSpaces: true, spaceIds: [actor.spaceId] };
}

async function assertOwnSpaces(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "userId">,
  spaceIds: string[],
): Promise<void> {
  const members = await tx.spaceMember.findMany({
    where: { userId: actor.userId, spaceId: { in: spaceIds }, space: { deletingAt: null } },
    select: { spaceId: true },
  });
  if (members.length !== new Set(spaceIds).size) throw new ORPCError("NOT_FOUND");
}

type Joined = { spaceId: string; userId: string; allSpaces: boolean; secretId?: string | null };

/** A member's own server; an organization's is never placed in Spaces, so it is left out. */
function personalItem<Row extends { spaceId: string | null; userId: string | null }>(
  row: Row | null,
) {
  return row?.spaceId && row.userId ? { ...row, spaceId: row.spaceId, userId: row.userId } : null;
}

const CHOOSE_FOR_SPACE_TRANSACTION_OPTIONS = { timeout: 20_000 };

/** Secrets of an item available beyond one space are the account's, so every such space reads them. */
/** Callers already run inside a system bypass so the move stays in one RLS toggle. */
async function settleSecret(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "userId">,
  secretId: string | null | undefined,
  home: string,
  availability: SpaceAvailability,
): Promise<void> {
  if (!secretId) return;
  const spaceId = availability.allSpaces || availability.spaceIds.length > 1 ? null : home;
  await tx.secret.updateMany({ where: { id: secretId, userId: actor.userId }, data: { spaceId } });
}

async function applyToSkill(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "userId">,
  id: string,
  home: string,
  availability: SpaceAvailability,
) {
  await tx.agentSkill.update({
    where: { id },
    data: { spaceId: home, allSpaces: availability.allSpaces },
  });
  await tx.agentSkillSpace.deleteMany({ where: { skillId: id } });
  await tx.agentSkillSpace.createMany({
    data: availability.spaceIds
      .filter((spaceId) => spaceId !== home)
      .map((spaceId) => ({ skillId: id, spaceId, userId: actor.userId })),
  });
}

async function applyToServer(
  tx: Prisma.TransactionClient,
  actor: Pick<Actor, "userId">,
  server: { id: string; secretId: string | null; groupKey?: string | null },
  home: string,
  availability: SpaceAvailability,
) {
  await tx.mcpServer.update({
    where: { id: server.id },
    data: { spaceId: home, allSpaces: availability.allSpaces },
  });
  await tx.mcpServerSpace.deleteMany({ where: { serverId: server.id } });
  await tx.mcpServerSpace.createMany({
    data: availability.spaceIds
      .filter((spaceId) => spaceId !== home)
      .map((spaceId) => ({ serverId: server.id, spaceId, userId: actor.userId })),
  });
  // A group's servers share one credential, which stays on the account whatever one of them does.
  if (!server.groupKey) await settleSecret(tx, actor, server.secretId, home, availability);
}

/**
 * Place one of the actor's items in every space or exactly the chosen ones.
 * Callers verified ownership and run inside a system bypass so cross-space moves are allowed.
 */
async function placeAsSystem(
  tx: Prisma.TransactionClient,
  actor: Actor,
  kind: AvailabilityKind,
  item: Joined & { id: string },
  requested: SpaceAvailability,
): Promise<SpaceAvailability> {
  const spaceIds = [...new Set(requested.spaceIds)];
  const home = requested.allSpaces
    ? item.spaceId
    : spaceIds.includes(item.spaceId)
      ? item.spaceId
      : spaceIds.includes(actor.spaceId)
        ? actor.spaceId
        : spaceIds[0]!;
  const availability: SpaceAvailability = {
    allSpaces: requested.allSpaces,
    spaceIds: [home, ...spaceIds.filter((id) => id !== home)],
  };
  if (kind === "skill") {
    const skill = await tx.agentSkill.findUniqueOrThrow({ where: { id: item.id } });
    await assertNameFreeWhereAvailable(tx, "skill", actor, skill.name, availability, skill.id);
    await applyToSkill(tx, actor, item.id, home, availability);
    return availability;
  }
  if (kind === "mcpServer") {
    // Adding an account holds this lock, so the list below has every account of the server.
    await lockOwner(tx, actor.userId, "names:mcpServer");
    // An account goes wherever its server does, in every Space.
    const accountIds = await tx.mcpServer.findMany({
      where: { accountOfId: item.id, userId: actor.userId },
      select: { id: true },
    });
    // Each row's secret is rewritten below; in id order, as an address change takes them.
    for (const id of [item.id, ...accountIds.map((row) => row.id)].sort())
      await lockMcpOAuthMaterial(tx, id);
    const server = await tx.mcpServer.findUniqueOrThrow({ where: { id: item.id } });
    const accounts = await tx.mcpServer.findMany({
      where: { accountOfId: server.id, userId: actor.userId },
    });
    for (const row of [server, ...accounts])
      await assertNameFreeWhereAvailable(tx, "mcpServer", actor, row.slug, availability, row.id);
    for (const row of [server, ...accounts])
      await applyToServer(tx, actor, row, home, availability);
    return availability;
  }
  const [skills, servers] = await Promise.all([
    tx.agentSkill.findMany({ where: { installId: item.id, userId: actor.userId } }),
    tx.mcpServer.findMany({ where: { installId: item.id, userId: actor.userId } }),
  ]);
  for (const skill of skills)
    await assertNameFreeWhereAvailable(tx, "skill", actor, skill.name, availability, skill.id);
  for (const server of servers)
    await assertNameFreeWhereAvailable(
      tx,
      "mcpServer",
      actor,
      server.slug,
      availability,
      server.id,
    );
  await tx.capabilityInstall.update({
    where: { id: item.id },
    data: { spaceId: home, allSpaces: availability.allSpaces },
  });
  await tx.capabilityInstallSpace.deleteMany({ where: { installId: item.id } });
  await tx.capabilityInstallSpace.createMany({
    data: availability.spaceIds
      .filter((spaceId) => spaceId !== home)
      .map((spaceId) => ({ installId: item.id, spaceId, userId: actor.userId })),
  });
  await settleSecret(tx, actor, item.secretId, home, availability);
  for (const skill of skills) await applyToSkill(tx, actor, skill.id, home, availability);
  for (const server of servers) await applyToServer(tx, actor, server, home, availability);
  return availability;
}

/**
 * Make an item the actor can see here available in every space or exactly the chosen ones.
 * A plugin's skills and connectors follow its install. When the space an item was added in is
 * no longer chosen, it moves to the first chosen one.
 */
export async function setAvailability(
  prisma: PrismaClient,
  actor: Actor,
  input: { kind: AvailabilityKind; id: string } & SpaceAvailability,
): Promise<SpaceAvailability> {
  if (!input.spaceIds.length) throw new ORPCError("BAD_REQUEST", { message: "Choose a space" });
  return prisma.$transaction(async (tx) => {
    // Plugin parts changes hold this lock while adding parts where the install is placed.
    if (input.kind === "install") await lockOwner(tx, actor.userId, "plugin");
    await assertOwnSpaces(tx, actor, input.spaceIds);
    const visible = { id: input.id, ...availableInSpace(actor) };
    // A plugin's own skills and connectors are placed through the plugin.
    const item: (Joined & { id: string; accountOfId?: string | null }) | null =
      input.kind === "skill"
        ? personalItem(await tx.agentSkill.findFirst({ where: { ...visible, source: "user" } }))
        : input.kind === "mcpServer"
          ? personalItem(await tx.mcpServer.findFirst({ where: { ...visible, installId: null } }))
          : personalItem(await tx.capabilityInstall.findFirst({ where: visible }));
    if (!item) throw new ORPCError("NOT_FOUND");
    if (item.accountOfId)
      throw new ClientError("BAD_REQUEST", "An MCP account is available wherever its server is.");
    return runAsSystemInTransaction(tx, "change where an owner's item is available", () =>
      placeAsSystem(tx, actor, input.kind, item, input),
    );
  });
}

type OwnedItem = AccountItem & { row: Joined & { id: string } };

/** The actor's own items in every space, read by owner since most live outside this space. */
async function ownItems(
  db: Pick<Prisma.TransactionClient, "agentSkill" | "mcpServer" | "capabilityInstall">,
  actor: Actor,
): Promise<OwnedItem[]> {
  const include = { availableIn: AVAILABILITY_SELECT };
  const [skills, servers, installs] = await Promise.all([
    db.agentSkill.findMany({
      where: { userId: actor.userId, source: "user" },
      include,
      orderBy: { name: "asc" },
    }),
    // An account follows its server, so it is never placed on its own.
    db.mcpServer.findMany({
      where: { userId: actor.userId, installId: null, accountOfId: null },
      include,
      orderBy: { name: "asc" },
    }),
    db.capabilityInstall.findMany({
      where: { userId: actor.userId, kind: { in: ["plugin", "mcp", "api", "graphql"] } },
      include,
      orderBy: { name: "asc" },
    }),
  ]);
  const item = (
    kind: AvailabilityKind,
    row: Joined & { id: string; name: string } & {
      availableIn: Array<{ spaceId: string }>;
    },
  ): OwnedItem => ({
    kind,
    id: row.id,
    name: row.name,
    availability: spaceAvailability(row),
    row,
  });
  return [
    ...installs.flatMap((row) => {
      const own = personalItem(row);
      return own ? [item("install", own)] : [];
    }),
    ...servers.flatMap((row) => {
      const own = personalItem(row);
      return own ? [item("mcpServer", own)] : [];
    }),
    ...skills.flatMap((row) => {
      const own = personalItem(row);
      return own ? [item("skill", own)] : [];
    }),
  ];
}

export async function listOwnItems(prisma: PrismaClient, actor: Actor): Promise<AccountItem[]> {
  const items = await runAsSystem("owner's items across their spaces", () =>
    ownItems(prisma, actor),
  );
  return items.map(({ row: _row, ...item }) => item);
}

/**
 * Make exactly `chosen` of the actor's items available in `spaceId`, as a new space's first
 * step. Each item keeps its other spaces; one available everywhere that is left out becomes
 * available in all the actor's other spaces instead.
 */
export async function chooseForSpace(
  prisma: PrismaClient,
  actor: Actor,
  input: { spaceId: string; items: Array<{ kind: AvailabilityKind; id: string }> },
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const memberships = await tx.spaceMember.findMany({
      where: { userId: actor.userId, space: { deletingAt: null } },
      select: { spaceId: true },
    });
    if (!memberships.some((m) => m.spaceId === input.spaceId)) throw new ORPCError("NOT_FOUND");
    const others = memberships.map((m) => m.spaceId).filter((id) => id !== input.spaceId);
    const chosen = new Set(input.items.map((entry) => `${entry.kind}:${entry.id}`));
    await runAsSystemInTransaction(tx, "choose owner's items for a space", async () => {
      for (const item of await ownItems(tx, actor)) {
        const { allSpaces, spaceIds } = item.availability;
        const here = allSpaces || spaceIds.includes(input.spaceId);
        const want = chosen.has(`${item.kind}:${item.id}`);
        if (want === here) continue;
        const next: SpaceAvailability = want
          ? { allSpaces: false, spaceIds: [...spaceIds, input.spaceId] }
          : {
              allSpaces: false,
              spaceIds: allSpaces ? others : spaceIds.filter((id) => id !== input.spaceId),
            };
        // An item only in this space has nowhere else to stay; leaving it out is not a removal.
        if (!next.spaceIds.length) continue;
        await placeAsSystem(tx, actor, item.kind, item.row, next);
      }
    });
  }, CHOOSE_FOR_SPACE_TRANSACTION_OPTIONS);
}

/**
 * Before a space is deleted, move items added there that are also available elsewhere to
 * another of their owner's spaces, so deleting a space never deletes what other spaces use.
 * An item whose name is taken in the space it would move to goes with the deleted space.
 */
export async function rehomeItemsLeaving(prisma: PrismaClient, spaceId: string): Promise<void> {
  await runAsSystem("keep items other spaces use when their space is deleted", async () => {
    const include = { availableIn: AVAILABILITY_SELECT };
    const where = { spaceId, OR: [{ allSpaces: true }, { availableIn: { some: {} } }] };
    const [installs, servers, skills] = await Promise.all([
      prisma.capabilityInstall.findMany({ where, include }),
      // An account moves with its server below, so the two share one outcome.
      prisma.mcpServer.findMany({
        where: { ...where, installId: null, accountOfId: null },
        include,
      }),
      prisma.agentSkill.findMany({ where: { ...where, installId: null }, include }),
    ]);
    const nextHome = async (row: {
      userId: string;
      allSpaces: boolean;
      availableIn: Array<{ spaceId: string }>;
    }) => {
      const listed = row.availableIn.map((entry) => entry.spaceId).find((id) => id !== spaceId);
      if (listed || !row.allSpaces) return listed;
      const other = await prisma.spaceMember.findFirst({
        where: { userId: row.userId, spaceId: { not: spaceId }, space: { deletingAt: null } },
        orderBy: { createdAt: "asc" },
        select: { spaceId: true },
      });
      return other?.spaceId;
    };
    const move = async (
      kind: AvailabilityKind,
      row: Parameters<typeof nextHome>[0] & { id: string },
    ) => {
      const home = await nextHome(row);
      if (!home) return;
      try {
        await prisma.$transaction(async (tx) => {
          if (kind === "install") {
            await tx.capabilityInstall.update({ where: { id: row.id }, data: { spaceId: home } });
            await tx.agentSkill.updateMany({
              where: { installId: row.id },
              data: { spaceId: home },
            });
            await tx.mcpServer.updateMany({
              where: { installId: row.id },
              data: { spaceId: home },
            });
            await tx.capabilityInstallSpace.deleteMany({
              where: { installId: row.id, spaceId: home },
            });
          } else if (kind === "mcpServer") {
            // Adding an account holds this lock, so every account of the server moves with it.
            await lockOwner(tx, row.userId, "names:mcpServer");
            const accounts = await tx.mcpServer.findMany({
              where: { accountOfId: row.id, spaceId },
              select: { id: true },
            });
            const ids = [row.id, ...accounts.map((account) => account.id)];
            await tx.mcpServer.updateMany({ where: { id: { in: ids } }, data: { spaceId: home } });
            await tx.mcpServerSpace.deleteMany({ where: { serverId: { in: ids }, spaceId: home } });
          } else {
            await tx.agentSkill.update({ where: { id: row.id }, data: { spaceId: home } });
            await tx.agentSkillSpace.deleteMany({ where: { skillId: row.id, spaceId: home } });
          }
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    };
    for (const row of installs)
      if (row.userId) await move("install", { ...row, userId: row.userId });
    for (const row of servers) {
      const own = personalItem(row);
      if (own) await move("mcpServer", own);
    }
    for (const row of skills) if (row.userId) await move("skill", { ...row, userId: row.userId });
  });
}

export async function serverAvailability(
  tx: Prisma.TransactionClient,
  server: { id: string; spaceId: string; allSpaces: boolean },
): Promise<SpaceAvailability> {
  const availableIn = await tx.mcpServerSpace.findMany({
    where: { serverId: server.id },
    select: { spaceId: true },
  });
  return spaceAvailability({ ...server, availableIn });
}
