import { sanitizeMessagingLabel } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import type { OutboundLane, OutboundRow } from "./messaging-outbound-queue.js";
import { splitOutboundBody } from "./messaging-platforms.js";
import type { TeamChatReply } from "./team-chat/team-chat-delivery.js";
import { loadTeamChatReply } from "./team-chat/team-chat-delivery.js";
import { resolveMessagingThreadId } from "./team-chat/team-chat-messaging.js";

/** Telegram Business thread ids take the form `<provider>:biz:<connectionId>:<chatId>`. */
export function isTelegramBusinessConversation(conversationId: string): boolean {
  const parts = conversationId.split(":");
  return parts.length === 4 && parts[1] === "biz";
}

type RecordIn = (
  tx: Prisma.TransactionClient,
  lane: OutboundLane,
  rows: OutboundRow[],
  options?: { replace?: boolean },
) => Promise<string[]>;

/**
 * Holds a completed Telegram Business reply as a draft and records an approval prompt in the
 * connected account owner's 1:1 DM. If the owner is no longer linked, discards the draft rather
 * than sending unapproved text to an external contact.
 */
export async function recordBusinessDraft(deps: {
  prisma: PrismaClient;
  recordIn: RecordIn;
  outbound: Parameters<typeof splitOutboundBody>[0];
  messageId: string;
  conversation: {
    provider: string;
    displayName?: string | null;
    botId?: string;
    userId?: string;
  };
  body: string;
  files: TeamChatReply["files"];
}): Promise<OutboundLane | undefined> {
  const { prisma, recordIn, outbound, messageId, conversation, body, files } = deps;
  const ownerIdentity =
    conversation.botId && conversation.userId
      ? await prisma.messagingIdentity.findUnique({
          where: {
            botId_userId: { botId: conversation.botId, userId: conversation.userId },
          },
          select: { id: true, provider: true },
        })
      : null;
  if (!ownerIdentity || ownerIdentity.provider !== conversation.provider) {
    await prisma.externalMessage.updateMany({
      where: { id: messageId, status: "running" },
      data: { status: "draft_discarded" },
    });
    return undefined;
  }
  const contact = sanitizeMessagingLabel(conversation.displayName ?? "contact") || "contact";
  const preview = body || (files.length === 1 ? "[1 attachment]" : `[${files.length} attachments]`);
  const draftBody = `Draft reply to ${contact}:\n\n${preview}\n\nReply YES to send or NO to discard.`;
  const parts = splitOutboundBody(outbound, draftBody);
  const ownerLane: OutboundLane = { identityId: ownerIdentity.id };
  const recorded = await prisma.$transaction(async (tx) => {
    const claimed = await tx.externalMessage.updateMany({
      where: { id: messageId, status: "running" },
      data: { status: "draft_pending" },
    });
    if (claimed.count !== 1) return false;
    const baseKey = `draft:${messageId}:${ownerIdentity.id}`;
    await recordIn(
      tx,
      ownerLane,
      parts.map((part, index) => ({
        idempotencyKey: index === 0 ? baseKey : `${baseKey}:${index + 1}`,
        kind: "dm",
        identityId: ownerIdentity.id,
        body: part,
      })),
    );
    return true;
  });
  return recorded ? ownerLane : undefined;
}

/**
 * Atomically claims a pending business draft, records the reply into the contact's business chat,
 * and writes a short confirmation to the owner's 1:1 DM. Returns both lanes to send on success.
 */
export async function approveBusinessDraftReply(deps: {
  prisma: PrismaClient;
  recordIn: RecordIn;
  send: (lanes: OutboundLane[]) => Promise<void>;
  resolveOutbound: (provider: string) => Promise<Parameters<typeof splitOutboundBody>[0]>;
  teamChatFiles: (
    reply: TeamChatReply | undefined,
    provider: string,
  ) => Promise<TeamChatReply["files"]>;
  teamChatReplyText: (
    reply: TeamChatReply | undefined,
    run: { spaceId: string; bot: { name: string } },
    provider: string,
    allowSilence: boolean,
  ) => string;
  fileRows: (files: TeamChatReply["files"], baseKey: string, threadId: string) => OutboundRow[];
  externalMessageId: string;
  identity: { id: string; provider: string; botId: string; userId: string };
}): Promise<boolean> {
  const { prisma, recordIn, send, externalMessageId, identity } = deps;
  return runAsSystem("approve a Telegram Business draft reply", async () => {
    const draft = await prisma.externalMessage.findFirst({
      where: {
        id: externalMessageId,
        status: "draft_pending",
        externalConversation: {
          provider: identity.provider,
          botId: identity.botId,
          userId: identity.userId,
        },
      },
      include: {
        externalConversation: true,
        run: {
          select: {
            id: true,
            spaceId: true,
            sourceMessageId: true,
            bot: { select: { name: true } },
          },
        },
      },
    });
    if (!draft?.run) return false;
    const conversation = draft.externalConversation;
    const reply = await loadTeamChatReply(prisma, draft.run.id);
    const files = await deps.teamChatFiles(reply, conversation.provider);
    const body = reply?.silent
      ? ""
      : deps.teamChatReplyText(reply, draft.run, conversation.provider, files.length > 0);
    if (!body && files.length === 0) return false;
    const contactLane: OutboundLane = {
      identityId: null,
      threadId: resolveMessagingThreadId(conversation.conversationId, draft.replyThreadId),
    };
    const ownerLane: OutboundLane = { identityId: identity.id };
    const baseKey = `external-message:${draft.id}`;
    const parts = body
      ? splitOutboundBody(await deps.resolveOutbound(conversation.provider), body)
      : [];
    const contact = sanitizeMessagingLabel(conversation.displayName ?? "contact") || "contact";
    const claimed = await prisma.$transaction(async (tx) => {
      const updated = await tx.externalMessage.updateMany({
        where: { id: draft.id, status: "draft_pending" },
        data: { status: "delivered" },
      });
      if (updated.count !== 1) return false;
      await recordIn(tx, contactLane, [
        ...parts.map((part, index) => ({
          idempotencyKey: index === 0 ? baseKey : `${baseKey}:${index + 1}`,
          kind: "team",
          threadId: contactLane.threadId,
          body: part,
          sourceMessageId: reply?.id ?? draft.run!.sourceMessageId,
        })),
        ...deps.fileRows(files, baseKey, contactLane.threadId),
      ]);
      await recordIn(
        tx,
        ownerLane,
        [
          {
            idempotencyKey: `command:approve:draft:${draft.id}`,
            kind: "dm",
            identityId: identity.id,
            body: `Sent to ${contact}.`,
          },
        ],
        { replace: true },
      );
      return true;
    });
    if (!claimed) return false;
    await send([contactLane, ownerLane]);
    return true;
  });
}
