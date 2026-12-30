import type { Actor, GroupMember, MentionTargetInput } from "@rakazo/contracts";
import { GROUP_MEMBER_MIN, resolveBotAvatarSet } from "@rakazo/contracts";
import { ClientError, resolveGroupTargets } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";
import {
  connectionIn,
  createGroupRepos,
  createRepos,
  IsolationError,
  lockSpaceGroup,
} from "@rakazo/db";
import { hasExternalChat } from "./thread-external-chat.js";

export type ThreadTarget =
  | {
      kind: "bot";
      botId: string;
      threadId: string;
      bot: Awaited<ReturnType<ReturnType<typeof createRepos>["getBot"]>>;
    }
  | {
      kind: "group";
      groupId: string;
      threadId: string;
      groupName: string;
      // A member's status changes with thread events, so the snapshot reads it with its cursor.
      members: Omit<GroupMember, "status">[];
      memberBotIds: string[];
    };

export function splitMentionTargets(mentions: MentionTargetInput[] | undefined) {
  const personMentionIds = new Set<string>();
  const botMentionIds = new Set<string>();
  const groupMentionIds = new Set<string>();
  const routineMentionIds = new Set<string>();
  const connectorMentionIds = new Set<string>();
  for (const mention of mentions ?? []) {
    if (typeof mention === "string") {
      botMentionIds.add(mention);
      continue;
    }
    if (mention.kind === "person") personMentionIds.add(mention.id);
    if (mention.kind === "bot") botMentionIds.add(mention.id);
    if (mention.kind === "group") groupMentionIds.add(mention.id);
    if (mention.kind === "routine") routineMentionIds.add(mention.id);
    if (mention.kind === "connector") connectorMentionIds.add(mention.id);
  }
  return {
    botMentionIds: [...botMentionIds],
    personMentionIds: [...personMentionIds],
    groupMentionIds: [...groupMentionIds],
    routineMentionIds: [...routineMentionIds],
    connectorMentionIds: [...connectorMentionIds],
  };
}

export async function resolveOwnedConnectorDisplayNames(
  tx: Prisma.TransactionClient,
  actor: Actor,
  connectionIds: string[],
) {
  if (!connectionIds.length) return [];
  const rows = await tx.connection.findMany({
    where: {
      id: { in: connectionIds },
      ...connectionIn(actor),
      status: "connected",
    },
    select: { id: true, displayName: true },
  });
  if (rows.length !== connectionIds.length) throw new IsolationError();
  const byId = new Map(rows.map((row) => [row.id, row.displayName]));
  return connectionIds.map((id) => byId.get(id) ?? "connector");
}

export async function lockAndLoadGroupMembers(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: Extract<ThreadTarget, { kind: "group" }>,
) {
  await lockSpaceGroup(tx, actor, target.groupId);
  const group = await tx.chatGroup.findFirst({
    where: {
      id: target.groupId,
      spaceId: actor.spaceId,
      archivedAt: null,
      thread: { id: target.threadId },
    },
    include: {
      members: {
        where: { bot: { archivedAt: null } },
        include: {
          bot: {
            select: {
              id: true,
              name: true,
              color: true,
              avatarSet: true,
              externalChatId: true,
              externalChatRevision: true,
            },
          },
        },
        orderBy: [{ createdAt: "asc" }, { botId: "asc" }],
      },
    },
  });
  if (!group || group.members.length < GROUP_MEMBER_MIN) throw new IsolationError();
  if (group.members.some(({ bot }) => hasExternalChat(bot)))
    throw new ClientError("CONFLICT", "An external assistant chat cannot take part in a group.");
  return group.members.map((member) => ({
    botId: member.bot.id,
    name: member.bot.name,
    color: member.bot.color,
    avatarSet: resolveBotAvatarSet(member.bot.avatarSet),
  }));
}

export async function groupMentionPeople(
  db: Pick<Prisma.TransactionClient, "spaceMember">,
  actor: Actor,
  input: { text?: string; mentions?: MentionTargetInput[] },
) {
  if (
    !input.text?.includes("@") &&
    !input.mentions?.some((m) => typeof m !== "string" && m.kind === "person")
  )
    return [];
  const rows = await db.spaceMember.findMany({
    where: { spaceId: actor.spaceId },
    select: { userId: true, member: { select: { user: { select: { name: true } } } } },
  });
  return rows.map((row) => ({ userId: row.userId, name: row.member.user.name }));
}

export function groupSendTargets(
  members: Array<{ botId: string; name: string }>,
  input: { text?: string; mentions?: MentionTargetInput[] },
  replied: string | undefined,
  people: { userId: string; name: string }[] = [],
) {
  const { botMentionIds, personMentionIds } = splitMentionTargets(input.mentions);
  if (personMentionIds.some((id) => !people.some((person) => person.userId === id)))
    throw new IsolationError();
  return resolveGroupTargets(
    {
      text: input.text ?? "",
      members: members.map((member) => ({ id: member.botId, name: member.name })),
      people: people.map((person) => ({ id: person.userId, name: person.name })),
      explicitMentions: botMentionIds,
      explicitPeople: personMentionIds,
    },
    replied,
  );
}

/** The bot whose message a send replies to, if any. */
export async function replyParentBotId(
  prisma: Pick<PrismaClient, "message">,
  target: { threadId: string },
  input: { replyToMessageId?: string; replyQuotes?: Array<{ messageId: string }> },
): Promise<string | undefined> {
  const id = input.replyToMessageId ?? input.replyQuotes?.[0]?.messageId;
  if (!id) return undefined;
  const reply = await prisma.message.findFirst({
    where: { id, threadId: target.threadId, role: "bot" },
    select: { botId: true },
  });
  return reply?.botId ?? undefined;
}

// In a single-bot chat only a picked teammate redirects a send. Plain text can
// refer to a person while asking the bot a question.
export function botChatRecipients(
  botId: string,
  { personMentionIds, botMentionIds }: ReturnType<typeof splitMentionTargets>,
) {
  return {
    alertUserIds: personMentionIds.length ? personMentionIds : undefined,
    wakeBot: !personMentionIds.length || botMentionIds.includes(botId),
  };
}

export async function assertBotChatRecipients(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: Extract<ThreadTarget, { kind: "bot" }>,
  alertUserIds: string[],
) {
  if (target.bot.thread?.memberUserId !== null || target.bot.access === "selected")
    throw new IsolationError();
  const members = await tx.spaceMember.count({
    where: { spaceId: actor.spaceId, userId: { in: alertUserIds } },
  });
  if (members !== alertUserIds.length) throw new IsolationError();
}

export function sendTargetBotIds(
  target:
    | { kind: "bot"; botId: string }
    | { kind: "group"; members: Array<{ botId: string; name: string }> },
  input: { text?: string; mentions?: MentionTargetInput[] },
  replied?: string,
  people: { userId: string; name: string }[] = [],
): string[] {
  if (target.kind === "bot")
    return botChatRecipients(target.botId, splitMentionTargets(input.mentions)).wakeBot
      ? [target.botId]
      : [];
  return groupSendTargets(target.members, input, replied, people).botIds;
}

export async function resolveThreadTarget(
  prisma: PrismaClient,
  actor: Actor,
  input: { botId?: string; groupId?: string; sideThreadId?: string },
  options: { includeArchived?: boolean } = {},
): Promise<ThreadTarget> {
  const repos = createRepos(prisma);
  const groupRepos = createGroupRepos(prisma);
  if (input.botId) {
    const bot = await repos.getBot(actor, input.botId, options);
    if (!bot.thread) throw new IsolationError();
    if (input.sideThreadId) {
      const thread = await prisma.thread.findFirst({
        where: {
          id: input.sideThreadId,
          spaceId: actor.spaceId,
          memberUserId: actor.userId,
          sideChatOfMessage: { threadId: bot.thread.id },
        },
      });
      if (!thread) throw new IsolationError();
      return { kind: "bot", botId: bot.id, threadId: thread.id, bot: { ...bot, thread } };
    }
    return {
      kind: "bot",
      botId: bot.id,
      threadId: bot.thread.id,
      bot,
    };
  }
  if (input.groupId) {
    const group = await groupRepos.getGroupTarget(actor, input.groupId);
    if (!group.thread) throw new IsolationError();
    const members = group.members.map((member) => ({
      botId: member.bot.id,
      name: member.bot.name,
      color: member.bot.color,
      avatarSet: resolveBotAvatarSet(member.bot.avatarSet),
    }));
    return {
      kind: "group",
      groupId: group.id,
      threadId: group.thread.id,
      groupName: group.name,
      members,
      memberBotIds: members.map((member) => member.botId),
    };
  }
  throw new IsolationError();
}

export async function threadHead(prisma: PrismaClient, target: ThreadTarget) {
  const latest = await prisma.event.findFirst({
    where: { threadId: target.threadId },
    orderBy: { seq: "desc" },
    select: { seq: true },
  });
  return { threadId: target.threadId, cursor: latest?.seq ?? -1 };
}
