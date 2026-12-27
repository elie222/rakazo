import type { Actor, ExternalConversation, ExternalConversationPolicy } from "@rakazo/contracts";
import { AutomatedSenderPoliciesSchema, TeamChatAccessSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { isOwnerRole } from "../billing/billing.js";
import { visibleBotWhere } from "../bots/bot-access.js";
import { othersBusinessChatWhere } from "../bots/business-chats.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { Prisma as PrismaNamespace } from "../database/client.js";
import { IsolationError } from "../database/scope.js";
import { withNewestThreadMessages } from "../threads/preview-messages.js";
import { previewFromBlocks } from "../threads/thread-listing.js";
import { readStateFor, unreadFor } from "../threads/thread-reads.js";

interface ExternalBotSenderRow {
  externalConversationId: string;
  senderId: string;
  senderName: string;
}

export function createExternalConversationRepos(prisma: PrismaClient) {
  return {
    async listForSpaces(spaceIds: string[], userId: string): Promise<ExternalConversation[]> {
      if (spaceIds.length === 0) return [];
      const memberships =
        typeof prisma.spaceMember?.findMany === "function"
          ? await prisma.spaceMember.findMany({
              where: { spaceId: { in: spaceIds }, userId },
              select: { spaceId: true, role: true },
            })
          : spaceIds.map((spaceId) => ({ spaceId, role: "owner" }));
      const ownerSpaceIds = memberships.filter((m) => isOwnerRole(m.role)).map((m) => m.spaceId);
      const memberSpaceIds = memberships.filter((m) => !isOwnerRole(m.role)).map((m) => m.spaceId);
      if (ownerSpaceIds.length === 0 && memberSpaceIds.length === 0) return [];
      const where: Prisma.ExternalConversationWhereInput = {
        thread: { isNot: null },
        NOT: othersBusinessChatWhere(userId),
        OR: [
          ...(ownerSpaceIds.length > 0
            ? [{ spaceId: { in: ownerSpaceIds }, bot: { archivedAt: null } }]
            : []),
          ...(memberSpaceIds.length > 0
            ? [
                {
                  spaceId: { in: memberSpaceIds },
                  bot: { archivedAt: null, AND: [visibleBotWhere(userId, false)] },
                },
              ]
            : []),
        ],
      };
      const rows = await prisma.externalConversation.findMany({
        where,
        select: {
          id: true,
          spaceId: true,
          botId: true,
          provider: true,
          displayName: true,
          participantNames: true,
          teamChatAmbientEnabled: true,
          teamChatRules: true,
          teamChatAccess: true,
          automatedSenderPolicies: true,
          updatedAt: true,
          thread: { select: { id: true, reads: readStateFor(userId) } },
        },
        orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
      });
      const previewed = await withNewestThreadMessages(prisma, rows, 1);
      const conversationIds = previewed.map((row) => row.id);
      const senderRows =
        conversationIds.length === 0
          ? []
          : await prisma.$queryRaw<ExternalBotSenderRow[]>(PrismaNamespace.sql`
              SELECT e."externalConversationId", e."senderId", e."senderName"
              FROM unnest(${conversationIds}::text[]) AS c(id)
              CROSS JOIN LATERAL (
                SELECT "externalConversationId", "senderId", "senderName", "createdAt"
                FROM external_messages
                WHERE "externalConversationId" = c.id AND "senderIsBot"
                ORDER BY "createdAt" DESC
                LIMIT 100
              ) e
              ORDER BY e."externalConversationId", e."createdAt" DESC
            `);
      const messagesByConversation = new Map<
        string,
        Array<{ senderId: string; senderName: string }>
      >();
      for (const row of senderRows) {
        const sender = { senderId: row.senderId, senderName: row.senderName };
        const list = messagesByConversation.get(row.externalConversationId);
        if (list) list.push(sender);
        else messagesByConversation.set(row.externalConversationId, [sender]);
      }
      const conversations = previewed.map((conversation) => ({
        ...conversation,
        messages: messagesByConversation.get(conversation.id) ?? [],
      }));
      return conversations.map((conversation) => {
        if (!conversation.thread) {
          throw new IsolationError("External conversation is missing its thread");
        }
        return {
          id: conversation.id,
          spaceId: conversation.spaceId,
          botId: conversation.botId,
          provider: conversation.provider,
          displayName: conversation.displayName,
          participantNames: conversation.participantNames,
          teamChatAmbientEnabled: conversation.teamChatAmbientEnabled,
          teamChatRules: conversation.teamChatRules,
          teamChatAccess: TeamChatAccessSchema.catch("channel").parse(conversation.teamChatAccess),
          automatedSenderPolicies: AutomatedSenderPoliciesSchema.parse(
            conversation.automatedSenderPolicies,
          ),
          automatedSenders: [
            ...new Map(
              conversation.messages.map(({ senderId, senderName }) => [
                senderId,
                { id: senderId, name: senderName },
              ]),
            ).values(),
          ],
          threadId: conversation.thread.id,
          preview: previewFromBlocks(conversation.thread.messages[0]?.blocks),
          unread: unreadFor(conversation.thread),
          updatedAt: conversation.updatedAt.toISOString(),
        };
      });
    },

    /** The thread of a conversation the actor linked; only they answer what its runs wait on. */
    async ownThread(
      actor: Actor,
      externalConversationId: string,
    ): Promise<{ threadId: string; title: string }> {
      const conversation = await prisma.externalConversation.findFirst({
        where: { id: externalConversationId, spaceId: actor.spaceId, userId: actor.userId },
        select: {
          displayName: true,
          bot: { select: { name: true } },
          thread: { select: { id: true } },
        },
      });
      if (!conversation?.thread) throw new IsolationError();
      return {
        threadId: conversation.thread.id,
        title: conversation.displayName ?? conversation.bot.name,
      };
    },

    botChoices,

    async updatePolicy(
      actor: Actor,
      externalConversationId: string,
      policy: ExternalConversationPolicy,
      previousPolicy?: ExternalConversationPolicy,
      botId?: string,
    ): Promise<ExternalConversationPolicy> {
      // Visible to the whole space, but the policy decides when the bot acts with the
      // linking member's chat connection, so only that member changes it.
      const owner = { id: externalConversationId, spaceId: actor.spaceId, userId: actor.userId };
      if (botId) {
        const choices = await botChoices(actor, externalConversationId);
        if (!choices.some((choice) => choice.id === botId)) throw new IsolationError();
      }
      const result = await prisma.externalConversation.updateMany({
        where: {
          ...owner,
          ...(previousPolicy && {
            teamChatAmbientEnabled: previousPolicy.teamChatAmbientEnabled,
            teamChatRules: previousPolicy.teamChatRules,
            teamChatAccess: previousPolicy.teamChatAccess,
            automatedSenderPolicies: { equals: previousPolicy.automatedSenderPolicies },
          }),
        },
        data: { ...policy, ...(botId && { botId }) },
      });
      if (result.count !== 1) {
        if (
          previousPolicy &&
          (await prisma.externalConversation.findFirst({ where: owner, select: { id: true } }))
        ) {
          throw new ClientError("CONFLICT", "This conversation changed. Reload its settings.");
        }
        throw new IsolationError();
      }
      return policy;
    },
  };

  /**
   * The bots a channel can answer as: its linking member's own bots in its space. Only a channel
   * that came in through a workspace that member connected can change bot; others get none.
   */
  async function botChoices(
    actor: Actor,
    externalConversationId: string,
  ): Promise<Array<{ id: string; name: string }>> {
    if (!(await movableChannel(actor, externalConversationId))) return [];
    return prisma.bot.findMany({
      where: { spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
      select: { id: true, name: true },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    });
  }

  /** A channel the actor linked through a workspace they connected, which can change bot. */
  async function movableChannel(actor: Actor, externalConversationId: string): Promise<boolean> {
    const conversation = await prisma.externalConversation.findFirst({
      where: { id: externalConversationId, spaceId: actor.spaceId, userId: actor.userId },
      select: { provider: true, workspaceId: true, externalKey: true },
    });
    if (!conversation) return false;
    const installation = await prisma.messagingInstallation.findFirst({
      where: {
        provider: conversation.provider,
        workspaceId: conversation.workspaceId,
        spaceId: actor.spaceId,
        userId: actor.userId,
      },
      select: { id: true },
    });
    // A workspace's channels are keyed under it; a deployment-wide bot's channels are not.
    return Boolean(installation && conversation.externalKey.startsWith(`${installation.id}:`));
  }
}
