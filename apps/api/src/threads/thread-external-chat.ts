import { isStopMessage } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { ClientError, callIdFromClientNonce, runStatusSources } from "@rakazo/core";
import type { Prisma } from "@rakazo/db";
import { conversationRunsWhere, lockRows, personalOrganizationSlug } from "@rakazo/db";
import type { sendThreadMessage } from "./thread-dispatch.js";
import type { ThreadTarget } from "./thread-target.js";

export type ExternalChatIntent = { id: string; revision: number };
type PinnedChat = { externalChatId: string | null; externalChatRevision: number | null };

export function hasExternalChat(route: PinnedChat | undefined) {
  return route?.externalChatId != null || route?.externalChatRevision != null;
}

export function sameExternalChat(a: PinnedChat | undefined, b: PinnedChat | undefined) {
  return (
    (a?.externalChatId ?? null) === (b?.externalChatId ?? null) &&
    (a?.externalChatRevision ?? null) === (b?.externalChatRevision ?? null)
  );
}

export class ExternalChatChangedError extends ClientError {
  constructor() {
    super("CONFLICT", "The assistant chat changed. Reopen the chat and try again.");
  }
}

export function assertLocalAssistantChat(enabled: boolean | undefined) {
  if (!enabled)
    throw new ClientError(
      "FORBIDDEN",
      "Direct assistant chat is available only in local development.",
    );
}

export async function lockBotChat(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: Extract<ThreadTarget, { kind: "bot" }>,
  { stopping = false } = {},
) {
  await lockRows(tx, { threads: target.threadId });
  // Binding changes hold the thread. An archive can also change a bound bot without it.
  const snapshot = await readBotChat(tx, actor, target);
  const author =
    snapshot?.authorName == null ? undefined : { id: actor.userId, name: snapshot.authorName };
  if (!hasExternalChat(snapshot)) return { author, route: undefined };
  if (stopping) {
    const runs = await tx.run.findMany({
      where: { ...conversationRunsWhere(target.threadId), status: runStatusSources("cancelled") },
      select: { id: true },
    });
    await lockRows(tx, { runs: runs.map(({ id }) => id) }, { mode: "noKeyUpdate" });
  }
  await lockRows(tx, { bots: target.botId }, { mode: "share" });
  const row = await readBotChat(tx, actor, target);
  if (!row || !hasExternalChat(row)) return { author, route: undefined };
  const { externalChatId, externalChatRevision, ownerChat } = row;
  if (!ownerChat || !externalChatId || externalChatRevision == null)
    throw new ClientError(
      "FORBIDDEN",
      "This assistant chat is available only in its owner's private chat.",
    );
  return { author, route: { externalChatId, externalChatRevision } };
}

async function readBotChat(
  tx: Prisma.TransactionClient,
  actor: Actor,
  target: Extract<ThreadTarget, { kind: "bot" }>,
) {
  const [row] = await tx.$queryRaw<
    Array<PinnedChat & { ownerChat: boolean; authorName: string | null }>
  >`
    SELECT b."externalChatId", b."externalChatRevision", u.name AS "authorName",
      CASE WHEN b."externalChatId" IS NOT NULL AND b."externalChatRevision" IS NOT NULL
        THEN b."userId" = ${actor.userId} AND b."archivedAt" IS NULL
          AND b."conversationMode" = 'private'
          AND t."userId" = b."userId" AND t."memberUserId" = b."userId"
          AND t."memberBotId" = b.id
          AND t."botId" IS NULL AND t."groupId" IS NULL AND t."externalConversationId" IS NULL
          AND t."sideChatOfMessageId" IS NULL AND t."helperBotId" IS NULL
          AND EXISTS (
            SELECT 1 FROM spaces s JOIN organization o ON o.id = s."organizationId"
            WHERE s.id = t."spaceId" AND s."isDefault" AND s."createdByUserId" = b."userId"
              AND o.slug = ${personalOrganizationSlug(actor.userId)}
          )
        ELSE false
      END AS "ownerChat"
    FROM threads t JOIN bots b ON b."spaceId" = t."spaceId"
    LEFT JOIN "user" u ON u.id = ${actor.userId}
    WHERE t.id = ${target.threadId} AND t."spaceId" = ${actor.spaceId} AND b.id = ${target.botId}`;
  return row;
}

export function directChatAdmission(
  actor: Actor,
  input: Parameters<typeof sendThreadMessage>[3],
  withRoutines: boolean,
) {
  return async (tx: Prisma.TransactionClient, chat: Extract<ThreadTarget, { kind: "bot" }>) => {
    const locked = await lockBotChat(tx, actor, chat, { stopping: isStopMessage(input) });
    admitExternalChatSend(locked.route, input, withRoutines);
    return locked;
  };
}

function admitExternalChatSend(
  route: Awaited<ReturnType<typeof lockBotChat>>["route"],
  input: Parameters<typeof sendThreadMessage>[3],
  withRoutines: boolean,
) {
  const expected = input.expectedExternalChat;
  if (expected?.id !== route?.externalChatId || expected?.revision !== route?.externalChatRevision)
    throw new ExternalChatChangedError();
  if (!route) return;
  if (
    !input.text?.trim() ||
    input.text.length > 8_000 ||
    input.text.includes("\u0000") ||
    input.meetingTranscript ||
    input.artifactIds?.length ||
    input.imageHandling ||
    input.mentions?.length ||
    input.helperReply ||
    input.replyToMessageId ||
    input.replyQuote ||
    input.replyQuotes ||
    input.fromPage ||
    input.pointSources?.length ||
    input.nativeCalendarDeviceKey ||
    input.nativeCalendarSessionId ||
    input.nativeCalendarDeviceDigest ||
    callIdFromClientNonce(input.clientNonce) ||
    input.clientNonce?.startsWith("messaging:") ||
    input.clientNonce?.startsWith("messaging-unverified:") ||
    withRoutines
  )
    throw new ClientError(
      "BAD_REQUEST",
      "This assistant chat accepts one plain text message up to 8,000 characters.",
    );
}
