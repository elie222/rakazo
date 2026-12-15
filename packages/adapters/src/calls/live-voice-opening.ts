import {
  CALL_CLIENT_NONCE_PREFIX,
  callRequestBlock,
  callRequestClientNonce,
  sliceWellFormed,
} from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { storedMessageBlocks } from "@rakazo/db";
import { liveVoiceBotCallContext, liveVoiceBotCallOpening } from "./live-voice.prompt.js";

/** Enough of an event or a routine to talk about; the bot itself reads the rest in the chat. */
const TASK_MAX = 1_500;
/** A muted device sends no sound, so the bot does not wait for it longer than this. */
const DEVICE_SOUND_MS = 2_500;

export interface LiveVoiceOpening {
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
    select: { id: true, blocks: true, runId: true },
  });
  const block = request && callRequestBlock(storedMessageBlocks(request));
  if (block?.status !== "answered") return null;
  const [run, said] = await Promise.all([
    request?.runId
      ? prisma.run.findFirst({
          where: { id: request.runId, threadId: call.threadId },
          select: { task: { select: { prompt: true } } },
        })
      : null,
    prisma.message.findFirst({
      where: {
        threadId: call.threadId,
        clientNonce: { startsWith: `${CALL_CLIENT_NONCE_PREFIX}${call.callId}:`, not: clientNonce },
      },
      select: { id: true },
    }),
  ]);
  const { reason, opening } = block;
  const task = run?.task?.prompt.trim();
  return {
    context: liveVoiceBotCallContext({
      reason,
      opening,
      task: task && sliceWellFormed(task, TASK_MAX),
    }),
    ...(said ? {} : { greeting: liveVoiceBotCallOpening(opening) }),
  };
}

/**
 * Runs `speak` once the device is on the call, which its first sound shows: what the bot says
 * before that plays to nobody.
 */
export function onDeviceSound(speak: () => void): { heard(): void; end(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const heard = () => {
    if (!timer) return;
    end();
    speak();
  };
  timer = setTimeout(heard, DEVICE_SOUND_MS);
  return { heard, end };
}
