import type { Actor } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { lockComputerQuotaUsers, restoreBotUnderComputerQuota } from "../computers/computers.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
import { IsolationError } from "../database/scope.js";
import { withTransactionRetry } from "../database/transaction-retry.js";
import { canSeeBot, sameAudience } from "./bot-visibility.js";

/**
 * Bring an archived bot back, within its computer's quota. A bot in an active group comes back
 * only while the group's other active bots are seen by the same people, since its sharing (or
 * theirs) may have changed while it was archived.
 */
export async function restoreArchivedBot(
  prisma: PrismaClient,
  actor: Pick<Actor, "userId" | "spaceId">,
  bot: { id: string; name: string; computer: { id: string; userId: string } | null },
): Promise<void> {
  await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      // Canonical order: user (computer quota) -> bots, sorted. No group row lock: every write
      // that changes a group's members holds all of its bots, this one included.
      if (bot.computer) await lockComputerQuotaUsers(tx, [bot.computer.userId]);
      const inActiveGroups = { group: { archivedAt: null, members: { some: { botId: bot.id } } } };
      const peers = await tx.chatGroupMember.findMany({
        where: { ...inActiveGroups, botId: { not: bot.id } },
        select: { botId: true },
      });
      const locked = new Set([bot.id, ...peers.map((peer) => peer.botId)]);
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM "bots" WHERE id IN (${Prisma.join([...locked].sort())}) ORDER BY id FOR NO KEY UPDATE`,
      );
      // The caller's read ran before the lock: sharing or the bot's computer may have changed since.
      if (!(await canSeeBot(tx, actor, bot.id))) throw new IsolationError();
      const current = await tx.bot.findUnique({
        where: { id: bot.id },
        select: { archivedAt: true, computer: { select: { id: true, userId: true } } },
      });
      if (!current?.archivedAt) return;
      if (
        current.computer?.id !== bot.computer?.id ||
        current.computer?.userId !== bot.computer?.userId
      ) {
        throw new ClientError("CONFLICT", "This bot's computer changed. Try again.");
      }

      const groups = await tx.chatGroup.findMany({
        where: inActiveGroups.group,
        orderBy: { id: "asc" },
        select: {
          name: true,
          members: { select: { botId: true, bot: { select: { archivedAt: true } } } },
        },
      });
      for (const group of groups) {
        // A group restored or joined before this bot's row was locked: its bots are not held.
        if (group.members.some((member) => !locked.has(member.botId))) {
          throw new ClientError("CONFLICT", "Group members changed. Refresh and try again.");
        }
        const others = group.members
          .filter((member) => member.botId !== bot.id && member.bot.archivedAt === null)
          .map((member) => member.botId);
        if (!(await sameAudience(tx, others, bot.id))) {
          throw new ClientError(
            "CONFLICT",
            `${bot.name} is in the group ${group.name}, whose other bots are shared with different people. Match their sharing or archive the group first.`,
          );
        }
      }

      if (bot.computer) {
        // The limit is the computer's owner's: a shared Team Computer is the space owner's.
        await restoreBotUnderComputerQuota(tx, {
          userId: bot.computer.userId,
          botId: bot.id,
          computerId: bot.computer.id,
        });
      } else {
        await tx.bot.update({ where: { id: bot.id }, data: { archivedAt: null } });
      }
    }),
  );
}
