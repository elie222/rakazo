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
/** A muted device sends no sound, so it is not waited for longer than this. */
const DEVICE_SOUND_MS = 5_000;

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
 * Keeps what the bot says until the device is on the call, which its first sound shows: earlier
 * it plays to nobody. So the bot can start on its first words while the device still connects.
 */
export class HeldOpening {
  private held: [payload: string, awaited?: boolean][] | undefined = [];
  private readonly timer = setTimeout(() => this.deviceHeard(), DEVICE_SOUND_MS);

  constructor(private readonly play: (payload: string, awaited?: boolean) => void) {}

  /** Plays it now, or once the device is there. */
  say(payload: string, awaited?: boolean): void {
    if (this.held) this.held.push([payload, awaited]);
    else this.play(payload, awaited);
  }

  deviceHeard(): void {
    if (!this.held) return;
    clearTimeout(this.timer);
    const held = this.held;
    this.held = undefined;
    for (const audio of held) this.play(...audio);
  }

  end(): void {
    clearTimeout(this.timer);
  }
}
