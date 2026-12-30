import { BotEmailRecipientSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { advisoryLock, botEmailSendLock } from "../database/advisory-locks.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";
import { organizationPolicyForSpace } from "../spaces/organization-policy.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const REASON = "an owner's email sends across their Spaces";

type EmailSend = {
  userId: string;
  botId: string;
  recipients: string[];
  verifiedReplySender?: string | undefined;
  approvedRecipients?: string[] | undefined;
};

async function recipientPolicy(tx: Prisma.TransactionClient, send: EmailSend) {
  const owner = await tx.user.findUnique({
    where: { id: send.userId },
    select: {
      email: true,
      emailVerified: true,
      deactivatedAt: true,
      botEmailDailyLimit: true,
      botEmailRepliesEnabled: true,
      botEmailAllowedRecipients: true,
      botEmailOwnerApprovals: true,
    },
  });
  if (!owner || owner.deactivatedAt || owner.botEmailDailyLimit <= 0) return "disabled" as const;
  if (!owner.emailVerified) return "unverified" as const;

  const addresses = [owner.email, ...owner.botEmailAllowedRecipients];
  if (owner.botEmailRepliesEnabled && send.verifiedReplySender)
    addresses.push(send.verifiedReplySender);
  if (owner.botEmailOwnerApprovals) {
    const mailbox = await tx.botEmailAddress.findUnique({
      where: { botId: send.botId },
      select: { allowedRecipients: true, bot: { select: { spaceId: true, userId: true } } },
    });
    if (mailbox) {
      if (!mailbox.bot || mailbox.bot.userId !== send.userId) return "disabled" as const;
      if (
        mailbox.allowedRecipients.length &&
        (await organizationPolicyForSpace(tx, mailbox.bot.spaceId)).allowPermanentApprovals
      )
        addresses.push(...mailbox.allowedRecipients);
      if (send.approvedRecipients) addresses.push(...send.approvedRecipients);
    }
  }
  const allowed = new Set(
    addresses.flatMap((address) => {
      const parsed = BotEmailRecipientSchema.safeParse(address);
      return parsed.success ? [parsed.data] : [];
    }),
  );
  const blocked = [
    ...new Set(
      send.recipients.filter((address) => {
        const parsed = BotEmailRecipientSchema.safeParse(address);
        return !parsed.success || !allowed.has(parsed.data);
      }),
    ),
  ];
  return { owner, blocked };
}

// The preview never authorizes delivery. Reservation rechecks under the owner's lock.
export async function botEmailApprovalRecipients(prisma: PrismaClient, send: EmailSend) {
  return runAsSystem(REASON, async () => {
    const policy = await recipientPolicy(prisma, send);
    return typeof policy === "string" || !policy.owner.botEmailOwnerApprovals ? [] : policy.blocked;
  });
}

/** Owner-scoped reservations serialize only the short database check, never delivery. */
export function reserveBotEmailSend(
  prisma: PrismaClient,
  send: EmailSend,
  now = new Date(),
): Promise<
  | { id: string }
  | "limit"
  | "disabled"
  | "unverified"
  | { blocked: string[]; ownerApprovals: boolean }
  | "too_many"
> {
  if (!send.recipients.length || send.recipients.length > 10)
    throw new Error("Reserve between one and ten recipients");
  const since = new Date(now.getTime() - DAY_MS);
  return runAsSystem(REASON, () =>
    prisma.$transaction(async (tx) => {
      // Previous-release workers use this lock; keep coordinating during rolling deploys.
      await advisoryLock(tx, botEmailSendLock(send.userId));
      await tx.$queryRaw`
        SELECT id FROM "user" WHERE id=${send.userId} FOR NO KEY UPDATE`;
      const policy = await recipientPolicy(tx, send);
      if (typeof policy === "string") return policy;
      const { owner, blocked } = policy;
      if (blocked.length) return { blocked, ownerApprovals: owner.botEmailOwnerApprovals };
      if (send.recipients.length > owner.botEmailDailyLimit) return "too_many";
      await tx.botEmailSend.deleteMany({ where: { userId: send.userId, sentAt: { lt: since } } });
      const total = await tx.botEmailSend.aggregate({
        where: { userId: send.userId },
        _sum: { recipientCount: true },
      });
      if ((total._sum.recipientCount ?? 0) + send.recipients.length > owner.botEmailDailyLimit)
        return "limit";
      return tx.botEmailSend.create({
        data: {
          userId: send.userId,
          botId: send.botId,
          sentAt: now,
          recipientCount: send.recipients.length,
        },
        select: { id: true },
      });
    }),
  );
}

export async function updateBotRecipients(
  tx: Prisma.TransactionClient,
  scope: { botId: string; userId: string; spaceId: string },
  addresses: string[],
  allow: boolean,
) {
  const { botId, userId, spaceId } = scope;
  await tx.$queryRaw`SELECT name FROM bot_email_addresses WHERE "botId"=${botId} FOR UPDATE`;
  const mailbox = await tx.botEmailAddress.findFirst({
    where: { botId, bot: { spaceId, userId, archivedAt: null } },
    select: { allowedRecipients: true },
  });
  if (!mailbox) throw new ClientError("NOT_FOUND", "This bot has no mailbox.");
  if (allow) {
    const owner = await tx.user.findUnique({
      where: { id: userId },
      select: { botEmailOwnerApprovals: true },
    });
    if (
      !owner?.botEmailOwnerApprovals ||
      !(await organizationPolicyForSpace(tx, spaceId)).allowPermanentApprovals
    )
      throw new ClientError("FORBIDDEN", "Saving email recipients is disabled.");
  }
  const allowedRecipients = allow
    ? [...new Set([...mailbox.allowedRecipients, ...addresses])]
    : mailbox.allowedRecipients.filter((a) => !addresses.includes(a));
  await tx.botEmailAddress.update({ where: { botId }, data: { allowedRecipients } });
  return allowedRecipients;
}
