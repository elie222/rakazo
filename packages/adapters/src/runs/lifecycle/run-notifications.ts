import type { NotificationMessage } from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import {
  abortableDelay,
  BACKGROUND_HELPER_TRIGGER,
  displayName,
  isBackgroundRunTrigger,
  plainTextFromMarkdown,
  redactSecrets,
  truncatedPlainText,
  truncatePlainText,
} from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  countUnreadInboxChats,
  ensureMemberThread,
  isOwnerRole,
  isPrivateBot,
  membersSnoozing,
  memorySuggestionReviewerIds,
  runAsSystem,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { memorySuggestionNotice } from "../../memory/memory-suggestions.prompt.js";
import { notificationIdentity } from "../../notifications/notification-identity.js";
import { messageBlocksText } from "../assembly/run-replies.prompt.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";

/** Limits chat alert recipients to members who can view a restricted bot. */
async function filterBotNotificationRecipients(
  prisma: PrismaClient,
  spaceId: string,
  bot: { id: string; userId?: string; access?: string | null } | undefined,
  recipients: string[],
): Promise<string[]> {
  if (!bot || bot.access !== "selected" || recipients.length === 0) return recipients;
  const [spaceMembers, botMembers] = await Promise.all([
    typeof prisma.spaceMember?.findMany === "function"
      ? prisma.spaceMember.findMany({
          where: { spaceId, userId: { in: recipients } },
          select: { userId: true, role: true },
        })
      : [],
    typeof prisma.botMember?.findMany === "function"
      ? prisma.botMember.findMany({
          where: { spaceId, botId: bot.id, userId: { in: recipients } },
          select: { userId: true },
        })
      : [],
  ]);
  const allowed = new Set<string>(botMembers.map((m) => m.userId));
  if (bot.userId) allowed.add(bot.userId);
  for (const m of spaceMembers) {
    if (isOwnerRole(m.role)) allowed.add(m.userId);
  }
  return recipients.filter((userId) => allowed.has(userId));
}

const COMPLETION_NOTIFICATION_MAX_CHARS = 180;
const NOTIFY_RECIPIENTS_AT_ONCE = 5;

export async function runNotificationsEnabled(
  prisma: PrismaClient,
  run: { spaceId: string; userId: string; botId: string; threadId: string },
): Promise<boolean> {
  return (await runNotice(prisma, run)).enabled;
}

async function runNotice(
  prisma: PrismaClient,
  run: { spaceId: string; userId: string; botId: string; threadId: string },
  routineId?: string | null,
): Promise<{
  enabled: boolean;
  /** The member a private chat belongs to: nobody else hears about it. */
  privateTo?: string | null;
  groupId: string | null;
  externalConversationId?: string | null;
  bot?: {
    id: string;
    name: string;
    color: string;
    avatarSet: string;
    userId?: string;
    access?: string | null;
  };
}> {
  // A routine carries its own notify setting, which decides on its failures.
  const routine = routineId
    ? await prisma.routine.findUnique({ where: { id: routineId }, select: { notify: true } })
    : null;
  const source = await prisma.run.findFirst({
    where: {
      botId: run.botId,
      threadId: run.threadId,
      spaceId: run.spaceId,
      userId: run.userId,
    },
    select: {
      bot: {
        select: {
          id: true,
          name: true,
          color: true,
          avatarSet: true,
          notifyOnFinish: true,
          userId: true,
          access: true,
        },
      },
      thread: { select: { groupId: true, externalConversationId: true, memberUserId: true } },
    },
  });
  if (!source) return { enabled: false, groupId: null };
  return {
    privateTo: source.thread.memberUserId,
    enabled: routine ? routine.notify : Boolean(source.thread.groupId || source.bot.notifyOnFinish),
    groupId: source.thread.groupId,
    externalConversationId: source.thread.externalConversationId,
    bot: source.bot,
  };
}

export async function notifyRun(
  deps: ExecutorDeps,
  run: {
    spaceId: string;
    userId: string;
    botId: string;
    threadId: string;
    trigger: string;
    routineId?: string | null;
    sourceMessageId?: string | null;
  },
  message: NotificationMessage,
  options: { retryOnFailure?: boolean } = {},
) {
  if (
    (!deps.notifications && !deps.events.publishChatAlert) ||
    (isBackgroundRunTrigger(run.trigger) && message.kind !== "help" && message.kind !== "takeover")
  )
    return;
  if (run.trigger === BACKGROUND_HELPER_TRIGGER && run.sourceMessageId) {
    const card = await deps.prisma.message.findFirst({
      where: { id: run.sourceMessageId, botId: run.botId, thread: { spaceId: run.spaceId } },
      select: { threadId: true },
    });
    if (!card) return;
    run = { ...run, threadId: card.threadId };
    message = { ...message, threadId: card.threadId };
  }
  const routineId = message.kind === "failure" ? run.routineId : null;
  const notice = await runNotice(deps.prisma, run, routineId).catch((error) => {
    if (options.retryOnFailure) throw error;
    getLogger().error("notification preference lookup", error);
    return null;
  });
  if (!notice?.enabled) return;
  // A reply is news to everyone in the Space. Only the person whose run it is can answer its
  // questions, take its screen, or fix what made it fail, and a reply to another bot is theirs.
  const rawRecipients = notice.privateTo
    ? [notice.privateTo]
    : message.kind === "completion" && run.trigger !== "bot_message"
      ? await spaceMemberIds(deps.prisma, run.spaceId).catch((error) => {
          if (options.retryOnFailure) throw error;
          getLogger().error("notification recipients", error);
          return [run.userId];
        })
      : [run.userId];
  const recipients = await filterBotNotificationRecipients(
    deps.prisma,
    run.spaceId,
    notice.bot,
    rawRecipients,
  );
  if (!recipients.length) return;
  await deliverChatNotice(deps, {
    spaceId: run.spaceId,
    recipients,
    message,
    groupId: notice.groupId,
    externalConversationId: notice.externalConversationId,
    bot: notice.bot,
    retryOnFailure: options.retryOnFailure,
  });
}

/**
 * A group mention limits alerts to the people named. Nothing goes to the person who wrote it, or anywhere when the chat is muted.
 */
export async function notifyMemberMessage(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "notifications">,
  input: {
    spaceId: string;
    threadId: string;
    authorUserId: string;
    text: string;
    messageId?: string;
    alertUserIds?: string[];
  },
) {
  if (!deps.notifications && !deps.events.publishChatAlert) return;
  const recipients = (await spaceMemberIds(deps.prisma, input.spaceId)).filter(
    (userId) =>
      userId !== input.authorUserId && (!input.alertUserIds || input.alertUserIds.includes(userId)),
  );
  if (!recipients.length) return;
  const [thread, author] = await Promise.all([
    deps.prisma.thread.findFirst({
      // A private chat has one member, who wrote the message: nobody else is told.
      where: {
        id: input.threadId,
        spaceId: input.spaceId,
        externalConversationId: null,
        memberUserId: null,
      },
      select: {
        bot: {
          select: {
            id: true,
            name: true,
            color: true,
            avatarSet: true,
            notifyOnFinish: true,
            userId: true,
            access: true,
          },
        },
        group: {
          select: {
            name: true,
            members: {
              orderBy: [{ createdAt: "asc" }, { botId: "asc" }],
              take: 1,
              select: { botId: true },
            },
          },
        },
        groupId: true,
      },
    }),
    deps.prisma.user.findUnique({ where: { id: input.authorUserId }, select: { name: true } }),
  ]);
  const botId = thread?.bot?.id ?? thread?.group?.members[0]?.botId;
  if (!thread || !botId || (!thread.groupId && !thread.bot?.notifyOnFinish)) return;
  const visibleRecipients = await filterBotNotificationRecipients(
    deps.prisma,
    input.spaceId,
    thread.bot ?? undefined,
    recipients,
  );
  if (!visibleRecipients.length) return;
  const chatName = thread.group?.name ?? thread.bot?.name ?? "";
  const authorName = displayName(author?.name ?? "", "Someone");
  await deliverChatNotice(deps, {
    spaceId: input.spaceId,
    recipients: visibleRecipients,
    message: {
      // Reads like a reply: new in the chat, nothing to act on.
      kind: "completion",
      title: displayName(chatName, "Chat"),
      body: completionNotificationPreview(`${authorName}: ${input.text}`),
      botId,
      threadId: input.threadId,
      ...(input.messageId ? { messageId: input.messageId } : {}),
    },
    groupId: thread.groupId,
    bot: thread.groupId ? undefined : (thread.bot ?? undefined),
  });
}

/**
 * A private bot's suggestion goes to its creator and the Space's owners alone, each in their own
 * chat with it; other members never hear of it. Their chats are not the proposer's to read, so
 * finding or making them bypasses row security.
 */
export async function notifyMemorySuggestion(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "notifications">,
  input: { spaceId: string; botId: string; proposerUserId: string; content: string },
) {
  if (!deps.notifications && !deps.events.publishChatAlert) return;
  await runAsSystem("notify a private bot's reviewers of a suggestion", async () => {
    const bot = await deps.prisma.bot.findFirst({
      where: { id: input.botId, spaceId: input.spaceId },
      select: {
        id: true,
        name: true,
        color: true,
        avatarSet: true,
        userId: true,
        conversationMode: true,
      },
    });
    if (!bot || !isPrivateBot(bot)) return;
    const reviewers = await memorySuggestionReviewerIds(deps.prisma, {
      spaceId: input.spaceId,
      botCreatorId: bot.userId,
    });
    // One reviewer's failed delivery must not cost the others theirs.
    const deliver = async (userId: string) => {
      const threadId = await ensureMemberThread(deps.prisma, {
        spaceId: input.spaceId,
        userId,
        botId: bot.id,
      });
      await deliverChatNotice(deps, {
        spaceId: input.spaceId,
        recipients: [userId],
        message: {
          kind: "completion",
          title: displayName(bot.name, "Bot"),
          body: completionNotificationPreview(memorySuggestionNotice(input.content)),
          botId: bot.id,
          threadId,
        },
        groupId: null,
        bot,
      });
    };
    await Promise.all(
      reviewers
        .filter((id) => id !== input.proposerUserId)
        .map((userId) => bestEffort("notify a reviewer of a memory suggestion", deliver(userId))),
    );
  });
}

/** Everyone in the Space. Leaving it ends their notifications from it. */
async function spaceMemberIds(prisma: PrismaClient, spaceId: string): Promise<string[]> {
  const members = await prisma.spaceMember.findMany({
    where: { spaceId },
    select: { userId: true },
  });
  return members.map((member) => member.userId);
}

/** Alerts open apps and pushes to each recipient's devices, with their own unread count. */
async function deliverChatNotice(
  deps: Pick<ExecutorDeps, "prisma" | "events" | "notifications">,
  input: {
    spaceId: string;
    recipients: string[];
    message: NotificationMessage;
    groupId: string | null;
    externalConversationId?: string | null;
    bot?: { id: string; name: string; color: string; avatarSet: string };
    retryOnFailure?: boolean;
  },
) {
  const { spaceId, groupId, bot } = input;
  // Team-chat runs live on an external conversation thread; the mobile push route opens the bot's
  // own chat, where this message ID cannot be resolved.
  const { messageId: _externalMessageId, ...withoutMessageId } = input.message;
  const message: NotificationMessage = input.externalConversationId
    ? withoutMessageId
    : input.message;
  // News in a chat waits for whoever snoozed it. Questions, takeovers and failures still reach
  // the person whose run it is: the chat is hidden, so this is how they would hear of it.
  const snoozing =
    message.kind === "completion"
      ? await membersSnoozing(deps.prisma, message.threadId, input.recipients).catch((error) => {
          // A retried delivery waits for the answer; otherwise everyone hears, rather than no one.
          if (input.retryOnFailure) throw error;
          getLogger().error("snoozed chat lookup", error);
          return new Set<string>();
        })
      : new Set<string>();
  const recipients = input.recipients
    .filter((userId) => !snoozing.has(userId))
    .map((userId) => ({
      userId,
      alertPublishedAt: publishChatAlert(
        deps.events,
        { spaceId, userId },
        message,
        groupId,
        input.externalConversationId,
      ),
    }));
  const notifications = deps.notifications;
  if (!notifications || !recipients.length) return;
  // One deadline across recipient batches. A later reply cannot postpone this one.
  const readBy = Date.now() + 1500;
  const replyId = message.kind === "completion" && message.runId ? message.messageId : undefined;
  async function skipPhonePush(replyId: string, userId: string) {
    const remaining = readBy - Date.now();
    if (remaining > 0) await abortableDelay(remaining);
    // Each recipient owns their read position, even when someone else started the run.
    const reply = await runAsSystem("check whether a push recipient saw the reply", () =>
      deps.prisma.message.findFirst({
        where: { id: replyId, threadId: message.threadId, thread: { spaceId } },
        select: {
          seq: true,
          thread: {
            select: { reads: { where: { userId }, select: { lastReadSeq: true } } },
          },
        },
      }),
    );
    return !reply || (reply.thread.reads[0]?.lastReadSeq ?? -1) >= reply.seq;
  }
  const sender = bot && (await notificationIdentity(bot));
  const deliver = async ({ userId, alertPublishedAt }: (typeof recipients)[number]) => {
    // The icon shows what the inbox shows: unread chats across the user's Spaces. Without a
    // count the push leaves the badge as it is.
    const badge = await countUnreadInboxChats(deps.prisma, { spaceId, userId }).catch((error) => {
      getLogger().error("unread chat count", error);
      return undefined;
    });
    return notifications
      .send(
        {
          ...message,
          alertPublishedAt,
          skipPhonePush: replyId ? () => skipPhonePush(replyId, userId) : undefined,
          ...(sender ? { sender } : {}),
          ...notificationChat(message.kind, groupId, input.externalConversationId),
          ...(badge === undefined ? {} : { badge }),
        },
        {
          operationId: "notify",
          traceId: message.botId,
          spaceId,
          userId,
          botId: message.botId,
          signal: new AbortController().signal,
        },
      )
      .then(
        () => undefined,
        (error: unknown) => {
          getLogger().error("run notification", error);
          return { error };
        },
      );
  };
  // A few members at a time, so a large Space does not take the whole connection pool at once.
  const failures: Array<{ error: unknown } | undefined> = [];
  for (let start = 0; start < recipients.length; start += NOTIFY_RECIPIENTS_AT_ONCE) {
    const batch = recipients.slice(start, start + NOTIFY_RECIPIENTS_AT_ONCE);
    failures.push(...(await Promise.all(batch.map(deliver))));
  }
  const failed = failures.find((failure) => failure !== undefined);
  if (failed && input.retryOnFailure) throw failed.error;
}

/** A team-chat page answers questions. Ordinary replies still open the bot. */
export function notificationChat(
  kind: NotificationMessage["kind"],
  groupId: string | null,
  externalConversationId?: string | null,
) {
  return {
    ...(groupId ? { groupId } : {}),
    ...(externalConversationId && kind === "help" ? { externalConversationId } : {}),
  };
}

/** Start the live broadcast alongside phone delivery. A failed broadcast needs desktop push. */
export async function publishChatAlert(
  events: Pick<ThreadEvents, "publishChatAlert"> | undefined,
  run: { spaceId: string; userId: string },
  message: NotificationMessage,
  groupId: string | null,
  /** A team-chat conversation's thread, whose page answers what its runs ask. */
  externalConversationId?: string | null,
) {
  if (!events?.publishChatAlert) return null;
  const startedAt = new Date();
  try {
    await events.publishChatAlert(run.userId, {
      kind: message.kind,
      title: truncatePlainText(message.title, COMPLETION_NOTIFICATION_MAX_CHARS),
      body: truncatePlainText(message.body, COMPLETION_NOTIFICATION_MAX_CHARS),
      spaceId: run.spaceId,
      botId: message.botId,
      threadId: message.threadId,
      ...notificationChat(message.kind, groupId, externalConversationId),
    });
    return startedAt;
  } catch (error) {
    getLogger().error("chat alert publish", error);
    return null;
  }
}

export function runSendsFinishNotification(trigger: string): boolean {
  // A background helper's result is announced by the turn that passes it on.
  return (
    trigger !== "created" &&
    trigger !== BACKGROUND_HELPER_TRIGGER &&
    !isBackgroundRunTrigger(trigger)
  );
}

/** User-facing text for completion notifications; empty when only tool/step activity remains. */
export function completionNotificationBody(assembled: string, blocks: MessageBlock[]): string {
  if (assembled) return assembled;
  return messageBlocksText(blocks);
}

/** Push body: Markdown stripped, then truncated so a cut cannot land inside a marker. */
export function completionNotificationPreview(text: string): string {
  return truncatedPlainText(text, COMPLETION_NOTIFICATION_MAX_CHARS);
}

/** A secret card can ask for a code or a login, so the title stays generic and the label short. */
export function secretAskNotification(botName: string, label: string, runSecrets: string[]) {
  // Strip and redact before shortening so no protected value is left half-shown.
  const text = plainTextFromMarkdown(redactSecrets(label, runSecrets), { maxSource: Infinity });
  const body = truncatePlainText(
    redactSecrets(text, runSecrets),
    COMPLETION_NOTIFICATION_MAX_CHARS,
  );
  return { title: `${botName} needs an answer`, body };
}

export function completionMarksUnread(
  trigger: string,
  text: string,
  userFacingPeerReply = false,
): boolean {
  if (trigger === "bot_message") return userFacingPeerReply;
  if (isBackgroundRunTrigger(trigger)) return false;
  return (
    (trigger !== "routine" && trigger !== "reaction" && trigger !== "webhook") || Boolean(text)
  );
}

export function subagentMarksUnread(
  trigger: string,
  status: "running" | "completed" | "failed",
  userFacingPeerReply = false,
) {
  if (isBackgroundRunTrigger(trigger)) return false;
  return (
    status === "failed" ||
    (trigger === "bot_message" && userFacingPeerReply) ||
    (trigger !== "routine" && trigger !== "webhook" && trigger !== "bot_message")
  );
}
