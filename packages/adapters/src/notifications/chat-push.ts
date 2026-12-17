import type {
  BackgroundJobPayloads,
  JobPublisher,
  NotificationMessage,
  NotificationProvider,
} from "@rakazo/adapter-kit";
import { chatPushJob, chatPushJobKey } from "@rakazo/adapter-kit";
import { settleWithTimeout } from "@rakazo/core";
import type { ContentLocation, PrismaClient } from "@rakazo/db";
import {
  ContentDecryptionError,
  ciphertextKeyId,
  contentEncryptionOf,
  countUnreadInboxChats,
  decryptText,
  encryptText,
} from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

/**
 * How long a reply's push waits, so a person reading the chat on another device marks it read
 * first and their phone stays quiet.
 */
const CHAT_PUSH_HOLD_MS = 20_000;

type Payload = BackgroundJobPayloads["push.chat"];
type Recipient = { spaceId: string; userId: string };
type Deps = { prisma: PrismaClient; notifications: NotificationProvider };

/** A reply's push waits to see whether it was read; anything that needs the person goes now. */
export function holdsChatPush(
  message: NotificationMessage,
): message is NotificationMessage & { messageId: string } {
  return message.kind === "completion" && Boolean(message.messageId);
}

/** Holds a reply's push, replacing one still waiting for the same chat and person. */
export async function holdChatPush(
  deps: { prisma: PrismaClient; jobs: Pick<JobPublisher, "enqueue"> },
  message: NotificationMessage & { messageId: string },
  recipient: Recipient,
): Promise<void> {
  const { alertPublishedAt, badge: _badge, ...notice } = message;
  const publishedAt =
    (await settleWithTimeout(alertPublishedAt, 1000)) === "timeout" ? null : await alertPublishedAt;
  const job = { ...recipient, threadId: message.threadId };
  await deps.jobs.enqueue(
    chatPushJob(
      {
        ...job,
        messageId: message.messageId,
        ...(publishedAt ? { alertPublishedAt: publishedAt.toISOString() } : {}),
        notice: await sealNotice(deps.prisma, job, JSON.stringify(notice)),
      },
      new Date(Date.now() + CHAT_PUSH_HOLD_MS),
    ),
  );
}

/** Sends a held push unless its person has read the chat past its message since. */
export async function sendHeldChatPush(deps: Deps, payload: Payload): Promise<void> {
  const { threadId, userId, messageId } = payload;
  const [message, read] = await Promise.all([
    deps.prisma.message.findFirst({ where: { id: messageId, threadId }, select: { seq: true } }),
    deps.prisma.threadRead.findUnique({
      where: { threadId_userId: { threadId, userId } },
      select: { lastReadSeq: true },
    }),
  ]);
  // Gone with a cleared chat, or already seen.
  if (!message || (read && read.lastReadSeq >= message.seq)) return;
  const notice = JSON.parse(await openNotice(deps.prisma, payload)) as NotificationMessage;
  // A desktop app that showed the alert live needs no push.
  const publishedAt = payload.alertPublishedAt ? new Date(payload.alertPublishedAt) : null;
  await sendChatPush(deps, { ...notice, alertPublishedAt: Promise.resolve(publishedAt) }, payload);
}

/** Pushes to one person's devices with their own unread count on the app icon. */
export async function sendChatPush(
  deps: Deps,
  message: NotificationMessage,
  { spaceId, userId }: Recipient,
): Promise<void> {
  // Without a count the push leaves the badge as it is.
  const badge = await countUnreadInboxChats(deps.prisma, { spaceId, userId }).catch((error) => {
    getLogger().error("unread chat count", error);
    return undefined;
  });
  await deps.notifications.send(
    { ...message, ...(badge === undefined ? {} : { badge }) },
    {
      operationId: "notify",
      traceId: message.botId,
      spaceId,
      userId,
      botId: message.botId,
      signal: new AbortController().signal,
    },
  );
}

/** The held push, bound to its job and person so a copy anywhere else fails to open. */
function noticeLocation(job: Pick<Payload, "threadId" | "userId">): ContentLocation {
  return {
    table: "graphile_worker.jobs",
    column: "payload.notice",
    rowId: chatPushJobKey(job.threadId, job.userId),
    owner: job.userId,
  };
}

/** The job queue's table sits outside content encryption, so the preview is sealed for it. */
async function sealNotice(
  prisma: PrismaClient,
  job: Pick<Payload, "spaceId" | "threadId" | "userId">,
  text: string,
): Promise<string> {
  const encryption = contentEncryptionOf(prisma);
  if (!encryption?.ring.encryptWrites) return text;
  return encryptText(await encryption.ring.current(job.spaceId), noticeLocation(job), text);
}

async function openNotice(prisma: PrismaClient, payload: Payload): Promise<string> {
  const keyId = ciphertextKeyId(payload.notice);
  if (!keyId) return payload.notice;
  const encryption = contentEncryptionOf(prisma);
  if (!encryption) throw new Error("Held push encryption is unavailable");
  const key = await encryption.ring.byId(keyId);
  if (key.spaceId !== payload.spaceId) {
    throw new ContentDecryptionError("Held push names another Space's key");
  }
  return decryptText(key, noticeLocation(payload), payload.notice);
}
