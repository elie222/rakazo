import { randomUUID } from "node:crypto";
import type { ActionApprovalRule } from "@rakazo/contracts";
import { withSavedApprovalRule } from "@rakazo/core";
import type { Prisma, PrismaClient } from "../database/client.js";
import { lockRows } from "../database/row-locks.js";
import { IsolationError } from "../database/scope.js";
import { transaction } from "../database/transaction-retry.js";
import { requireSpaceMember } from "../spaces/space-members.js";
import {
  botApprovalRulesFor,
  checkedApprovalRule,
  storedBotRules,
  withoutRevokedAllows,
} from "./approval-settings.js";
import { canViewBot } from "./bot-access.js";

type BotScope = { userId: string; spaceId: string; botId: string };

/** The rules a person set for one bot, which anyone who can reach the bot may keep. */
export async function listBotApprovalRules(prisma: PrismaClient, scope: BotScope) {
  if (!(await canViewBot(prisma, scope, scope.botId))) throw new IsolationError();
  const bot = await prisma.bot.findUniqueOrThrow({
    where: { id: scope.botId },
    select: { id: true, approvalRules: true },
  });
  return withoutRevokedAllows(prisma, scope.spaceId, botApprovalRulesFor(bot, scope.userId));
}

async function updateBotApprovalRules(
  tx: Prisma.TransactionClient,
  { botId: id, ...actor }: BotScope,
  update: (own: ActionApprovalRule[]) => ActionApprovalRule[],
) {
  await lockRows(tx, { bots: id }, { mode: "noKeyUpdate" });
  if (!(await canViewBot(tx, actor, id))) throw new IsolationError();
  const bot = await tx.bot.findUniqueOrThrow({
    where: { id },
    select: { id: true, approvalRules: true, updatedAt: true },
  });
  const others = storedBotRules(bot).filter((rule) => rule.userId !== actor.userId);
  const own = update(botApprovalRulesFor(bot, actor.userId));
  await tx.bot.update({
    where: { id },
    data: {
      approvalRules: [...others, ...own.map((rule) => ({ ...rule, userId: actor.userId }))],
      // A person's rules are their own: the shared bot has not changed.
      updatedAt: bot.updatedAt,
    },
  });
}

/** Serializable, as leaving the Space is, so neither misses the other's write. */
export function saveBotApprovalRule(
  prisma: PrismaClient,
  scope: BotScope,
  input: Pick<ActionApprovalRule, "effect" | "matchKind" | "matchValue">,
): Promise<ActionApprovalRule> {
  return transaction(
    prisma,
    async (tx) => {
      await requireSpaceMember(tx, scope);
      const saved = {
        ...(await checkedApprovalRule(tx, scope, input)),
        id: randomUUID(),
        createdAt: new Date().toISOString(),
      };
      await updateBotApprovalRules(tx, scope, (rules) => withSavedApprovalRule(rules, saved));
      return saved;
    },
    { serializable: true, contendedAttempts: 6 },
  );
}

export function removeBotApprovalRule(tx: Prisma.TransactionClient, scope: BotScope, id: string) {
  return updateBotApprovalRules(tx, scope, (rules) => rules.filter((rule) => rule.id !== id));
}
