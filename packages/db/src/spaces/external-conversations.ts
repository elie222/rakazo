import type { Actor, ExternalConversation, ExternalConversationPolicy } from "@rakazo/contracts";
import { AutomatedSenderPoliciesSchema } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { botVisibleWhere } from "../bots/bot-visibility.js";
import type { PrismaClient } from "../database/client.js";
import { Prisma } from "../database/client.js";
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
      const rows = await prisma.externalConversation.findMany({
        where: {
          spaceId: { in: spaceIds },
          bot: { archivedAt: null, ...botVisibleWhere(userId) },
          thread: { isNot: null },
        },
        select: {
          id: true,
          spaceId: true,
          botId: true,
          provider: true,
          displayName: true,
          participantNames: true,
          teamChatAmbientEnabled: true,
          teamChatRules: true,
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
          : await prisma.$queryRaw<ExternalBotSenderRow[]>(Prisma.sql`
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

    async updatePolicy(
      actor: Actor,
      externalConversationId: string,
      policy: ExternalConversationPolicy,
      previousPolicy?: ExternalConversationPolicy,
    ): Promise<ExternalConversationPolicy> {
      // Visible to the whole space, but the policy decides when the bot acts with the
      // linking member's chat connection, so only that member changes it.
      const owner = { id: externalConversationId, spaceId: actor.spaceId, userId: actor.userId };
      const result = await prisma.externalConversation.updateMany({
        where: {
          ...owner,
          ...(previousPolicy && {
            teamChatAmbientEnabled: previousPolicy.teamChatAmbientEnabled,
            teamChatRules: previousPolicy.teamChatRules,
            automatedSenderPolicies: { equals: previousPolicy.automatedSenderPolicies },
          }),
        },
        data: policy,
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
}
