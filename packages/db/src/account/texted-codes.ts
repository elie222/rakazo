import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { CodeCardAnswer, MessageBlock } from "@rakazo/contracts";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Prisma } from "../database/client.js";
import { ChangeLatch } from "../threads/event-stream.js";

/** A code card takes a texted code for this long after it is shown. */
export const CODE_CARD_OPEN_MS = 10 * 60_000;
/** A code card may follow the login fill it belongs to by at most this long. */
export const FILL_TO_CODE_CARD_MS = 5 * 60_000;
/** What a login lets a code follow is kept this long, longer than any card can follow it. */
export const LOGIN_RECORD_RETENTION_MS = 60 * 60_000;

const codeCardsTopic = (userId: string) => `texted-code-cards:${userId}`;

/**
 * Tells the person's relay, if it is waiting, that one of their runs opened a code card, or that
 * their relay was switched, replaced or disconnected.
 */
export async function publishCodeCard(
  realtime: RealtimeFanout | undefined,
  userId: string,
): Promise<void> {
  await realtime
    ?.publish(codeCardsTopic(userId), "")
    .catch((error: unknown) => getLogger().warn("code card signal not published", { error }));
}

/**
 * Watches for the person's code cards from now on, for a relay request held until one opens.
 * Subscribing before the windows are read means a card opened meanwhile still wakes the wait.
 */
export async function watchCodeCards(realtime: RealtimeFanout | undefined, userId: string) {
  const latch = new ChangeLatch();
  // Without a subscription the wait only times out, so the relay asks again a little later.
  const unsubscribe = await bestEffort(
    "watch code cards",
    realtime?.subscribe(codeCardsTopic(userId), () => latch.notify()),
  );
  const seen = latch.generation;
  return {
    /** Resolves when a card opened since the watch began, or after `ms`. */
    wait: (ms: number, signal?: AbortSignal) => latch.waitForChange(seen, ms, signal),
    close: async () => {
      await unsubscribe?.();
    },
  };
}

/**
 * Whether the person started this run themselves: a chat message from them, or a follow-up of
 * one, outside a group. Anything a schedule, another bot, a group or an outside message started
 * could be steered by someone else.
 */
export async function startedByPerson(
  db: Pick<Prisma.TransactionClient, "message" | "thread">,
  run: { trigger: string; userId: string; sourceMessageId: string | null; threadId: string },
): Promise<boolean> {
  if (run.trigger !== "user" && run.trigger !== "follow_up") return false;
  const thread = await db.thread.findFirst({
    where: { id: run.threadId },
    select: { groupId: true },
  });
  if (!thread || thread.groupId) return false;
  if (run.trigger === "user") return true;
  if (!run.sourceMessageId) return false;
  const source = await db.message.findFirst({
    where: { id: run.sourceMessageId },
    select: { role: true, authorUserId: true },
  });
  return source?.role === "user" && source.authorUserId === run.userId;
}

/**
 * A card as answered: whatever the relay found or noted for it is settled, and an answer the relay
 * typed says the code came from a text. Only the relay's own answer writer returns `filledFrom`.
 */
export function answeredCodeCard(
  block: Extract<MessageBlock, { kind: "ask" }>,
  answer: CodeCardAnswer | undefined,
): Extract<MessageBlock, { kind: "ask" }> {
  const { codeOffer: _offer, ...rest } = block;
  return answer?.filledFrom ? { ...rest, filledFrom: answer.filledFrom } : rest;
}
