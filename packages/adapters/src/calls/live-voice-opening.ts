import {
  BACKGROUND_RUN_TRIGGERS,
  CALL_CLIENT_NONCE_PREFIX,
  callRequestBlock,
  callRequestClientNonce,
  userVisibleMessages,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import {
  liveVoiceBotCallContext,
  liveVoiceBotCallOpening,
  recentChatContext,
} from "./live-voice.prompt.js";

interface LiveVoiceOpening {
  /** Why the bot called. */
  context: string;
  /** What makes it speak first; absent once something was said on this call. */
  greeting?: string;
}

/** What the live model needs on a call the bot placed and the user took; null for any other call. */
export async function loadLiveVoiceOpening(
  prisma: PrismaClient,
  call: { threadId: string; callId: string },
): Promise<LiveVoiceOpening | null> {
  const clientNonce = callRequestClientNonce(call.callId);
  const request = await prisma.message.findUnique({
    where: { threadId_clientNonce: { threadId: call.threadId, clientNonce } },
    select: { id: true, blocks: true },
  });
  const block = request && callRequestBlock(storedMessageBlocks(request));
  if (block?.status !== "answered") return null;
  const said = await prisma.message.findFirst({
    where: {
      threadId: call.threadId,
      clientNonce: { startsWith: `${CALL_CLIENT_NONCE_PREFIX}${call.callId}:`, not: clientNonce },
    },
    select: { id: true },
  });
  const { reason, opening } = block;
  return {
    context: liveVoiceBotCallContext({ reason, opening }),
    ...(said ? {} : { greeting: liveVoiceBotCallOpening(opening) }),
  };
}

const RECENT_CHAT_MESSAGES = 6;

/** A bounded tail of the caller's own direct chat. Never send tool payloads or attachments. */
export async function loadRecentVoiceChat(
  prisma: PrismaClient,
  threadId: string,
  userId: string,
  botId: string,
) {
  const rows = await prisma.message.findMany({
    where: {
      threadId,
      externalChat: false,
      OR: [
        { role: "user", authorUserId: userId },
        { role: "user", authorUserId: null, runId: { not: null } },
        { role: "bot", botId },
      ],
    },
    orderBy: { seq: "desc" },
    // Leave room for cards and tool-only rows that produce no chat text.
    take: RECENT_CHAT_MESSAGES * 2,
    select: {
      id: true,
      authorUserId: true,
      blocks: true,
      runId: true,
      role: true,
      replyToMessageId: true,
    },
  });
  const ids = rows.flatMap((row) => (row.runId ? [row.runId] : []));
  const runs = ids.length
    ? await prisma.run.findMany({
        where: { id: { in: ids }, trigger: { in: ["bot_message", ...BACKGROUND_RUN_TRIGGERS] } },
        select: { id: true, trigger: true },
      })
    : [];
  const messages = userVisibleMessages(
    rows
      .reverse()
      .map((row) => ({ ...row, runId: row.runId ?? undefined, blocks: storedMessageBlocks(row) })),
    {
      knownPeerRunIds: runs.filter((run) => run.trigger === "bot_message").map((run) => run.id),
      backgroundRunIds: runs.filter((run) => run.trigger !== "bot_message").map((run) => run.id),
      includeDelegatedReplyText: false,
    },
  );
  const lines = messages.flatMap(({ role, blocks, authorUserId }) => {
    // Unattributed peer receipts establish visibility but never become caller text.
    if (role === "user" && authorUserId !== userId) return [];
    const text = blocks
      .flatMap((b) => (b.kind === "text" ? [b.text] : []))
      .join("\n")
      .trim();
    return text ? [{ role, text: text.slice(0, 800) }] : [];
  });
  return recentChatContext(lines.slice(-RECENT_CHAT_MESSAGES));
}
