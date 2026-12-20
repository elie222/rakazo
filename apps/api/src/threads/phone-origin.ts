import type { PairedPhone } from "@rakazo/adapters";
import { pairedPhone } from "@rakazo/adapters";
import type { Actor, RpcInput } from "@rakazo/contracts";
import { PAIRED_DEVICE_KIND } from "@rakazo/contracts";
import { isCallClientNonce } from "@rakazo/core";
import type { Prisma, PrismaClient } from "@rakazo/db";

type Sender = {
  actor: Actor;
  nativeSessionId?: string;
  sessionId?: string;
  desktopDevice?: boolean;
};

export function mobileSession(context: Sender) {
  return !context.desktopDevice && context.sessionId === context.nativeSessionId
    ? context.nativeSessionId
    : undefined;
}

/** Only a direct text send can present a phone credential. Never route the token with the message. */
export async function sendingPhone(
  prisma: PrismaClient,
  context: Sender,
  input: RpcInput<"threads/send">,
  token: string | undefined,
) {
  const sessionId = mobileSession(context);
  if (
    !token ||
    !sessionId ||
    !input.botId ||
    input.groupId ||
    !input.expectedThreadId ||
    !input.clientNonce ||
    isCallClientNonce(input.clientNonce) ||
    !input.text?.trim() ||
    input.meetingTranscript ||
    input.artifactIds?.length ||
    input.mentions?.length ||
    input.replyToMessageId ||
    input.replyQuote ||
    input.replyQuotes ||
    input.fromPage ||
    input.pointSources
  )
    return;
  const phone = await pairedPhone(prisma, token, { userId: context.actor.userId, sessionId });
  return phone?.platform === "android" ? phone : undefined;
}

/** Hold the pairing, login and audience until commit. A concurrent change can only lose the hint. */
export async function recordPhoneOrigin(
  tx: Prisma.TransactionClient,
  actor: Actor,
  messageId: string,
  botId: string,
  phone: PairedPhone,
) {
  await tx.$executeRaw`
    UPDATE messages msg SET "sourceDeviceId" = ${phone.id}, "sourceDeviceSessionId" = ${phone.sessionId}
    WHERE msg.id = ${messageId} AND msg."sourceDeviceId" IS NULL
      AND msg."authorUserId" = ${actor.userId} AND msg.role = 'user'
      AND NOT EXISTS (SELECT 1 FROM pruned_message_nonces p
        WHERE p."threadId" = msg."threadId" AND p."clientNonce" = msg."clientNonce")
      AND EXISTS (
      SELECT 1
      FROM user_devices d
      JOIN "session" login ON login.id = d."sessionId" AND login."userId" = d."userId"
      JOIN "user" u ON u.id = d."userId" AND u."deactivatedAt" IS NULL AND NOT u."accountTeardownStarted"
      JOIN space_members m ON m."userId" = u.id AND m."spaceId" = ${actor.spaceId}
      JOIN bots b ON b.id = ${botId} AND b."spaceId" = m."spaceId" AND b."userId" = u.id
        AND b."archivedAt" IS NULL AND b."conversationMode" = 'private'
      JOIN threads t ON t."memberBotId" = b.id AND t."memberUserId" = u.id
        AND t."userId" = u.id AND t."spaceId" = b."spaceId" AND t."botId" IS NULL
        AND t."groupId" IS NULL AND t."helperBotId" IS NULL AND t."externalConversationId" IS NULL
        AND t.id = msg."threadId"
      WHERE d.id = ${phone.id} AND d."userId" = ${actor.userId} AND d."sessionId" = ${phone.sessionId}
        AND d."revokedAt" IS NULL AND d.kind = ${PAIRED_DEVICE_KIND.mobile} AND d.platform = 'android'
        AND login."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
      FOR SHARE OF d, login, u, m, b SKIP LOCKED
    )
  `;
}
