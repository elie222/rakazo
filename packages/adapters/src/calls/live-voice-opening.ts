import { CALL_CLIENT_NONCE_PREFIX, callRequestBlock, callRequestClientNonce } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import { liveVoiceBotCallContext, liveVoiceBotCallOpening } from "./live-voice.prompt.js";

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
