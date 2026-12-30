import type {
  Actor,
  BotAccess,
  BotAccessDetails,
  BotMemberRole,
  BotRestrictReason,
  SetBotAccessInput,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { isOwnerRole } from "../billing/billing.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { IsolationError } from "../database/scope.js";
import { organizationRole } from "../spaces/organization-members.js";
import {
  addableOrganizationMembers,
  addSpaceMemberInTransaction,
  isSpaceOwner,
} from "../spaces/space-members.js";
import { assertAssistantChatUnshared } from "./bot-external-chat.js";
import {
  assertCanChangeBot,
  isPrivateBot,
  lockBotForSettings,
  memberVisibleWhere,
} from "./member-threads.js";

export function botAccessOf(bot: { access?: string | null }): BotAccess {
  return bot.access === "selected" ? "selected" : "space";
}

export function botSpaceRoleOf(bot: { spaceRole?: string | null }): BotMemberRole {
  return bot.spaceRole === "user" ? "user" : "editor";
}

function botMemberRoleOf(role?: string | null): BotMemberRole {
  return role === "editor" ? "editor" : "user";
}

/** Checks whether `actor` owns `actor.spaceId`; tolerates partial Prisma mocks without `spaceMember`. */
export async function safeIsSpaceOwner(
  prisma: Partial<Pick<PrismaClient, "spaceMember">>,
  actor: Pick<Actor, "spaceId" | "userId">,
): Promise<boolean> {
  if (typeof prisma.spaceMember?.findUnique !== "function") return false;
  return isSpaceOwner({ spaceMember: prisma.spaceMember }, actor);
}

/** Artifacts a member may see through their bot (botless artifacts stay visible). */
export async function artifactVisibilityFilters(
  prisma: Partial<Pick<PrismaClient, "spaceMember">>,
  actor: Pick<Actor, "spaceId" | "userId">,
): Promise<Prisma.ArtifactWhereInput[]> {
  const spaceOwner = await safeIsSpaceOwner(prisma, actor);
  if (spaceOwner) return [memberVisibleWhere(actor.userId)];
  return [
    memberVisibleWhere(actor.userId),
    { OR: [{ botId: null }, { bot: visibleBotWhere(actor.userId, false) }] },
  ];
}

/** SQL visibility filter for `artifacts` CTE rows, preserving botless artifacts when unscoped. */
export async function artifactVisibilitySql(
  prisma: Partial<Pick<PrismaClient, "spaceMember">>,
  actor: Pick<Actor, "spaceId" | "userId">,
  scopeBotId: string | null,
): Promise<Prisma.Sql> {
  if (await safeIsSpaceOwner(prisma, actor)) return Prisma.empty;
  const exists = Prisma.sql`EXISTS (SELECT 1 FROM "bots" b WHERE b.id = "artifacts"."botId" AND b."spaceId" = "artifacts"."spaceId" AND ${visibleBotSql(actor.userId, false, "b")})`;
  return scopeBotId ? Prisma.sql`AND ${exists}` : Prisma.sql`AND ("botId" IS NULL OR ${exists})`;
}

/** Loads a bot in `actor.spaceId` and verifies `actor` can edit it (or throws IsolationError/FORBIDDEN). */
export async function assertEditableBotInSpace(
  db: Pick<PrismaClient, "bot" | "spaceMember"> & Partial<Pick<PrismaClient, "botMember">>,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
  options?: Parameters<typeof assertCanChangeBot>[3],
): Promise<{ id: string }> {
  const bot = await db.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId },
    select: { id: true, userId: true, conversationMode: true, access: true, spaceRole: true },
  });
  if (!bot) throw new IsolationError();
  await assertCanChangeBot(db, actor, bot, options);
  return { id: bot.id };
}

/**
 * Bots a Space member may see: every bot for a Space owner, otherwise Space-wide bots,
 * bots they own, and restricted bots where they have a `bot_members` row.
 * Always combine with `AND` when merged into queries that already carry an `OR`.
 */
export function visibleBotWhere(userId: string, isOwner: boolean): Prisma.BotWhereInput {
  if (isOwner) return {};
  return {
    OR: [{ access: "space" }, { userId }, { members: { some: { userId } } }],
  };
}

/** `visibleBotWhere` for rows already loaded with the viewer's `members` row. */
export function canViewBotRecord(
  bot: { userId: string; access?: string | null; members?: unknown[] },
  userId: string,
  isOwner: boolean,
): boolean {
  return (
    isOwner || botAccessOf(bot) === "space" || bot.userId === userId || Boolean(bot.members?.length)
  );
}

/**
 * Narrow SQL visibility predicate for raw SQL branches (`search.ts` and the `artifacts.ts` CTE).
 */
export function visibleBotSql(
  userId: string | null,
  isOwner: boolean,
  alias: "b" | "bots" = "b",
): Prisma.Sql {
  if (isOwner) return Prisma.sql`TRUE`;
  if (alias === "bots") {
    return Prisma.sql`(bots."access" = 'space' OR bots."userId" = ${userId} OR EXISTS (SELECT 1 FROM "bot_members" bm WHERE bm."botId" = bots.id AND bm."spaceId" = bots."spaceId" AND bm."userId" = ${userId}))`;
  }
  return Prisma.sql`(b."access" = 'space' OR b."userId" = ${userId} OR EXISTS (SELECT 1 FROM "bot_members" bm WHERE bm."botId" = b.id AND bm."spaceId" = b."spaceId" AND bm."userId" = ${userId}))`;
}

/** Whether `actor` can manage sharing, archive, or delete this bot (bot owner or Space owner). */
export function canManageBotAccessRecord(
  bot: { userId: string },
  userId: string,
  isOwner: boolean,
): boolean {
  return bot.userId === userId || isOwner;
}

/**
 * Whether `actor` can edit this bot's settings, tools, secrets, computer, or routines.
 * Preserves the private-mode invariant: when `conversationMode === "private"`, only the bot
 * owner or a Space owner can edit settings.
 */
export function canEditBotRecord(
  bot: {
    userId: string;
    conversationMode?: string | null;
    access?: string | null;
    spaceRole?: string | null;
  },
  userId: string,
  isOwner: boolean,
  memberRole?: string | null,
): boolean {
  if (canManageBotAccessRecord(bot, userId, isOwner)) return true;
  if (isPrivateBot(bot)) return false;
  if (botAccessOf(bot) === "selected") return memberRole === "editor";
  return botSpaceRoleOf(bot) === "editor";
}

/** Checks whether `actor` can currently view `botId` in `actor.spaceId`. */
export async function canViewBot(
  prisma: Pick<PrismaClient, "bot"> & Partial<Pick<PrismaClient, "spaceMember">>,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
): Promise<boolean> {
  if (typeof prisma.bot?.findFirst !== "function") return true;
  const owner = await safeIsSpaceOwner(prisma, actor);
  const bot = await prisma.bot.findFirst({
    where: {
      id: botId,
      spaceId: actor.spaceId,
      AND: [visibleBotWhere(actor.userId, owner)],
    },
    select: { id: true },
  });
  return Boolean(bot);
}

/** Computes why a bot cannot be restricted to selected people, or `null` if restriction is allowed. */
async function botRestrictReason(
  db: Pick<PrismaClient, "chatGroupMember" | "computer">,
  bot: { id: string; computerId: string | null; computerSwitching: boolean },
): Promise<BotRestrictReason | null> {
  const inGroup = await db.chatGroupMember.findFirst({
    where: { botId: bot.id },
    select: { groupId: true },
  });
  if (inGroup) return "in_group_chat";
  if (bot.computerSwitching) return "team_computer";
  if (bot.computerId) {
    const computer = await db.computer.findUnique({
      where: { id: bot.computerId },
      select: { scope: true },
    });
    if (computer?.scope === "team") return "team_computer";
  }
  return null;
}

async function readBotAccessDetails(
  db: Pick<
    PrismaClient,
    "bot" | "botMember" | "spaceMember" | "chatGroupMember" | "computer" | "member"
  >,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
  ownerKnown?: boolean,
): Promise<BotAccessDetails> {
  const spaceOwner = ownerKnown ?? (await isSpaceOwner(db, actor));
  const bot = await db.bot.findFirst({
    where: {
      id: botId,
      spaceId: actor.spaceId,
      AND: [visibleBotWhere(actor.userId, spaceOwner)],
    },
    select: {
      id: true,
      userId: true,
      conversationMode: true,
      space: { select: { organizationId: true, name: true } },
      access: true,
      spaceRole: true,
      computerId: true,
      computerSwitching: true,
      updatedAt: true,
      members: {
        select: { userId: true, role: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!bot) throw new IsolationError();
  if (!canManageBotAccessRecord(bot, actor.userId, spaceOwner)) {
    throw new ClientError("FORBIDDEN", "Only this bot's owner or a Space owner can manage access.");
  }

  const [canRestrictReason, spaceMemberRows] = await Promise.all([
    botRestrictReason(db, bot),
    db.spaceMember.findMany({
      where: { spaceId: actor.spaceId },
      select: {
        userId: true,
        role: true,
        member: {
          select: {
            role: true,
            user: {
              select: { id: true, name: true, email: true, image: true },
            },
          },
        },
      },
      orderBy: { createdAt: "asc" },
    }),
  ]);

  const ownerIds = new Set<string>([bot.userId]);
  const owners: BotAccessDetails["owners"] = [];
  const spaceMembers: BotAccessDetails["spaceMembers"] = [];
  const personByUserId = new Map<
    string,
    { userId: string; name: string; email: string; image: string | null }
  >();

  for (const row of spaceMemberRows) {
    const user = row.member.user;
    const person = {
      userId: row.userId,
      name: user.name || user.email,
      email: user.email,
      image: user.image ?? null,
    };
    personByUserId.set(row.userId, person);
    const isBotOwner = row.userId === bot.userId;
    const isRowSpaceOwner = isOwnerRole(row.role);
    if (isBotOwner || isRowSpaceOwner) {
      ownerIds.add(row.userId);
      owners.push({ ...person, isBotOwner, isSpaceOwner: isRowSpaceOwner });
    } else {
      spaceMembers.push(person);
    }
  }

  const members: BotAccessDetails["members"] = [];
  for (const member of bot.members) {
    if (ownerIds.has(member.userId)) continue;
    const person = personByUserId.get(member.userId);
    if (!person) continue;
    members.push({ ...person, role: botMemberRoleOf(member.role) });
  }

  const self = spaceMemberRows.find((row) => row.userId === actor.userId);
  const people =
    spaceOwner && isPrivateBot(bot) && self && organizationRole(self.member.role) !== "member"
      ? await addableOrganizationMembers(db, bot.space.organizationId, actor.spaceId)
      : undefined;
  return {
    ...(people?.length ? { organizationSharing: { spaceName: bot.space.name, people } } : {}),
    botId: bot.id,
    access: botAccessOf(bot),
    spaceRole: botSpaceRoleOf(bot),
    members,
    owners,
    spaceMembers,
    canRestrictReason,
    updatedAt: bot.updatedAt.toISOString(),
  };
}

/** Join the Space and grant use in one commit, without changing who else sees the bot. */
export async function distributeBot(
  prisma: PrismaClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: { botId: string; userId: string; expectedUpdatedAt: string },
) {
  return prisma.$transaction(async (tx) => {
    const added = await addSpaceMemberInTransaction(tx, {
      ...actor,
      memberUserId: input.userId,
      requireOrganizationAdmin: true,
    });
    const bot = await lockBotForSettings(tx, actor, input.botId);
    assertAssistantChatUnshared(bot);
    if (!added || !isPrivateBot(bot) || bot.updatedAt.toISOString() !== input.expectedUpdatedAt)
      throw new ClientError("CONFLICT", "Sharing changed. Refresh and try again.");
    if (bot.access === "selected") {
      await tx.botMember.create({
        data: {
          botId: input.botId,
          spaceId: actor.spaceId,
          userId: input.userId,
          role: "user",
        },
      });
    }
    await tx.bot.update({
      where: { id: input.botId },
      data: { ...(bot.access === "space" ? { spaceRole: "user" } : {}), updatedAt: new Date() },
    });
    return readBotAccessDetails(tx, actor, input.botId, true);
  });
}

export async function getBotAccess(
  prisma: PrismaClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  botId: string,
): Promise<BotAccessDetails> {
  return readBotAccessDetails(prisma, actor, botId);
}

/**
 * Updates a bot's access level, Space-wide role, and selected member list atomically under
 * `lockBotForSettings` (`FOR UPDATE`), enforcing group-chat and Team-Computer preconditions.
 */
export async function setBotAccess(
  prisma: PrismaClient,
  actor: Pick<Actor, "spaceId" | "userId">,
  input: SetBotAccessInput,
  onRestricted?: (
    tx: Prisma.TransactionClient,
    retainedUsers: string[],
  ) => Promise<(() => Promise<unknown>) | undefined>,
): Promise<BotAccessDetails> {
  let afterCommit: (() => Promise<unknown>) | undefined;
  const details = await prisma.$transaction(async (tx) => {
    const locked = await lockBotForSettings(tx, actor, input.botId);
    const spaceOwner = await isSpaceOwner(tx, actor);

    if (
      botAccessOf(locked) === "selected" &&
      !canManageBotAccessRecord(locked, actor.userId, spaceOwner)
    ) {
      const member = await tx.botMember.findFirst({
        where: { botId: input.botId, spaceId: actor.spaceId, userId: actor.userId },
        select: { userId: true },
      });
      if (!member) throw new IsolationError();
    }

    if (!canManageBotAccessRecord(locked, actor.userId, spaceOwner)) {
      throw new ClientError(
        "FORBIDDEN",
        "Only this bot's owner or a Space owner can manage access.",
      );
    }
    if (
      input.expectedUpdatedAt !== undefined &&
      locked.updatedAt &&
      locked.updatedAt.toISOString() !== input.expectedUpdatedAt
    ) {
      throw new ClientError(
        "CONFLICT",
        "Access settings changed while you were editing. Refresh and try again.",
      );
    }

    if (
      (input.access === "space" && locked.access === "selected") ||
      (input.access === "selected" && input.members?.some(({ userId }) => userId !== locked.userId))
    ) {
      assertAssistantChatUnshared(locked);
    }

    if (input.access === "selected") {
      const reason = await botRestrictReason(tx, {
        id: input.botId,
        computerId: locked.computerId,
        computerSwitching: locked.computerSwitching,
      });
      if (reason === "in_group_chat") {
        throw new ClientError(
          "CONFLICT",
          "Remove this bot from group chats before restricting access.",
        );
      }
      if (reason === "team_computer") {
        throw new ClientError(
          "CONFLICT",
          locked.computerSwitching
            ? "Wait for the computer switch to finish before restricting access."
            : "Switch this bot off the Team Computer before restricting access.",
        );
      }

      const spaceMembers = await tx.spaceMember.findMany({
        where: { spaceId: actor.spaceId },
        select: { userId: true, role: true },
      });
      const spaceMemberRoles = new Map(spaceMembers.map((m) => [m.userId, m.role]));
      const deduped = new Map<string, BotMemberRole>();
      for (const entry of input.members ?? []) {
        const spaceRole = spaceMemberRoles.get(entry.userId);
        if (!spaceRole) {
          throw new ClientError("BAD_REQUEST", "All selected people must belong to this Space.");
        }
        // Implicit owners (bot owner and Space owners) do not need explicit bot_members rows.
        if (entry.userId === locked.userId || isOwnerRole(spaceRole)) continue;
        deduped.set(entry.userId, entry.role);
      }

      await tx.bot.update({
        where: { id: input.botId },
        data: {
          access: "selected",
          updatedAt: new Date(),
          ...(input.spaceRole !== undefined ? { spaceRole: input.spaceRole } : {}),
        },
      });
      await tx.botMember.deleteMany({ where: { botId: input.botId } });
      if (deduped.size > 0) {
        await tx.botMember.createMany({
          data: [...deduped.entries()].map(([userId, role]) => ({
            spaceId: actor.spaceId,
            botId: input.botId,
            userId,
            role,
          })),
        });
      }
      afterCommit = await onRestricted?.(tx, [
        locked.userId,
        ...spaceMembers.filter((member) => isOwnerRole(member.role)).map((member) => member.userId),
        ...deduped.keys(),
      ]);
    } else {
      await tx.bot.update({
        where: { id: input.botId },
        data: {
          access: "space",
          updatedAt: new Date(),
          spaceRole: input.spaceRole ?? botSpaceRoleOf(locked),
        },
      });
      await tx.botMember.deleteMany({ where: { botId: input.botId } });
    }

    return readBotAccessDetails(tx, actor, input.botId, spaceOwner);
  });
  void afterCommit?.();
  return details;
}
