import { ORPCError } from "@orpc/server";
import { EMAIL_NOT_RECEIVED, emailTriggerError } from "@rakazo/adapters";
import type { BotEmailAddress, BotEmailAddresses } from "@rakazo/contracts";
import { BOT_EMAIL_NAME_TAKEN } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { claimBotEmailName, organizationPolicyForSpace, updateBotRecipients } from "@rakazo/db";
import type { RouterContext } from "../routes/context.js";

/** The bot's address, once claimed; null when this server receives no email. */
export async function botEmailAddress(
  prisma: PrismaClient,
  domain: string | undefined,
  botId: string,
): Promise<BotEmailAddress> {
  if (!domain) return null;
  const row = await prisma.botEmailAddress.findUnique({
    where: { botId },
    select: { name: true, allowedRecipients: true },
  });
  return {
    domain,
    ...(row ? { allowedRecipients: row.allowedRecipients } : {}),
    address: row ? `${row.name}@${domain}` : null,
  };
}

/** The addresses of the owner's own bots in this Space, for the Vault; null without email. */
export async function botEmailAddresses(
  prisma: PrismaClient,
  domain: string | undefined,
  owner: { spaceId: string; userId: string },
): Promise<BotEmailAddresses> {
  if (!domain) return null;
  const rows = await prisma.botEmailAddress.findMany({
    // Archived bots receive no mail, so their addresses would only mislead.
    where: { bot: { spaceId: owner.spaceId, userId: owner.userId, archivedAt: null } },
    select: { name: true, bot: { select: { id: true, name: true } } },
    orderBy: { name: "asc" },
  });
  return {
    domain,
    addresses: rows.flatMap((row) =>
      row.bot
        ? [{ botId: row.bot.id, botName: row.bot.name, address: `${row.name}@${domain}` }]
        : [],
    ),
  };
}

/** Give the bot `name`@domain for good; see claimBotEmailName. */
export async function claimBotEmailAddress(
  prisma: PrismaClient,
  domain: string | undefined,
  botId: string,
  name: string,
): Promise<{ address: string }> {
  if (!domain) throw new ORPCError("BAD_REQUEST", { message: EMAIL_NOT_RECEIVED });
  const result = await claimBotEmailName(prisma, botId, name);
  if (result === "has-another") {
    throw new ORPCError("CONFLICT", { message: "This bot already has an address." });
  }
  if (result === "taken") throw new ORPCError("CONFLICT", { message: BOT_EMAIL_NAME_TAKEN });
  return { address: `${name}@${domain}` };
}

/** Keep the name reserved. A stale confirmation must never detach a replacement address. */
export async function unlinkBotEmailAddress(
  prisma: PrismaClient,
  domain: string | undefined,
  botId: string,
  address: string,
) {
  const name = address.split("@")[0];
  if (!domain || !name || address !== `${name}@${domain}`) {
    throw new ClientError("CONFLICT", "The bot's email address changed.");
  }
  const result = await prisma.botEmailAddress.updateMany({
    where: { botId, name },
    data: { botId: null },
  });
  if (!result.count) {
    throw new ClientError("CONFLICT", "The bot's email address changed.");
  }
}

/** An email trigger needs a server that receives mail and a bot with an address. */
export async function assertEmailTrigger(
  prisma: PrismaClient,
  domain: string | undefined,
  botId: string,
): Promise<void> {
  const error = await emailTriggerError(prisma, domain, botId);
  if (error) throw new ClientError("BAD_REQUEST", error);
}

export function botEmailRoutes({ authed, repos, deps }: RouterContext) {
  return {
    emailAddress: authed.bots.emailAddress.handler(async ({ context, input }) => {
      const bot = await repos.getBot(context.actor, input.botId);
      // The address and its inbox are the owner's: other members of the Space never see it.
      if (bot.userId !== context.actor.userId) return null;
      const email = await botEmailAddress(deps.prisma, deps.env.inboundEmailDomain, bot.id);
      if (!email) return null;
      const owner = await deps.prisma.user.findUnique({
        where: { id: bot.userId },
        select: { botEmailOwnerApprovals: true },
      });
      if (
        owner?.botEmailOwnerApprovals &&
        (await organizationPolicyForSpace(deps.prisma, context.actor.spaceId))
          .allowPermanentApprovals
      )
        // Both clients retain this capability when they fill in the newly claimed address.
        return { ...email, allowedRecipients: email.allowedRecipients ?? [] };
      return { address: email.address, domain: email.domain };
    }),
    setEmailRecipient: authed.bots.setEmailRecipient.handler(async ({ context, input }) => {
      const bot = await repos.getBot(context.actor, input.botId);
      if (bot.userId !== context.actor.userId) throw new ORPCError("FORBIDDEN");
      const addresses = await deps.prisma.$transaction((tx) =>
        updateBotRecipients(tx, { ...context.actor, botId: bot.id }, [input.address], input.allow),
      );
      await deps.events.publishSpaceChange?.(context.actor.spaceId, "mail");
      return addresses;
    }),
    emailAddresses: authed.bots.emailAddresses.handler(async ({ context }) =>
      botEmailAddresses(deps.prisma, deps.env.inboundEmailDomain, context.actor),
    ),
    unlinkEmailAddress: authed.bots.unlinkEmailAddress.handler(async ({ context, input }) => {
      const bot = await repos.getBot(context.actor, input.botId);
      if (bot.userId !== context.actor.userId) {
        throw new ClientError("FORBIDDEN", "Only the bot's owner can unlink its email address.");
      }
      await unlinkBotEmailAddress(deps.prisma, deps.env.inboundEmailDomain, bot.id, input.address);
      await deps.events.publishSpaceChange?.(context.actor.spaceId, "mail");
      return { ok: true as const };
    }),
    claimEmailAddress: authed.bots.claimEmailAddress.handler(async ({ context, input }) => {
      const bot = await repos.getBot(context.actor, input.botId);
      if (bot.userId !== context.actor.userId) throw new ORPCError("FORBIDDEN");
      return claimBotEmailAddress(deps.prisma, deps.env.inboundEmailDomain, bot.id, input.name);
    }),
  };
}
