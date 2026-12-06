import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { CodeCardAnswer, MessageBlock } from "@rakazo/contracts";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Prisma } from "../database/client.js";
import { ChangeLatch } from "../threads/event-stream.js";

/** A code card takes a texted code for this long after it is shown. */
export const CODE_CARD_OPEN_MS = 10 * 60_000;
/** A code card may follow the login fill it belongs to by at most this long. */
export const FILL_TO_CODE_CARD_MS = 5 * 60_000;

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
 * A code card follows a complete saved-login fill and the person's relay is on: keep the bot's
 * computer for the run while the card is open, so none of the bot's other runs can use the page
 * between the login and the code. Called in the pause transaction, just after its leases expired;
 * the rows still naming this run are the computers it last held, which no other run took since.
 * The fence moves on, so the paused attempt's own release leaves the hold, and the run takes the
 * lease back when it resumes. An ignored card keeps the bot's computer work waiting until it closes.
 */
export async function holdComputerForCodeCard(
  tx: Pick<Prisma.TransactionClient, "textedCodeRelay" | "runLoginFill" | "computerExecutionLease">,
  run: { id: string; userId: string },
  origin: string,
  now = new Date(),
): Promise<void> {
  const relay = await tx.textedCodeRelay.findUnique({
    where: { userId: run.userId },
    select: { enabled: true, revokedAt: true },
  });
  if (!relay?.enabled || relay.revokedAt) return;
  const fill = await tx.runLoginFill.findFirst({
    where: {
      runId: run.id,
      origin,
      complete: true,
      consumedAt: null,
      filledAt: { gte: new Date(now.getTime() - FILL_TO_CODE_CARD_MS) },
    },
    select: { id: true },
  });
  if (!fill) return;
  await tx.computerExecutionLease.updateMany({
    where: { runId: run.id },
    data: { expiresAt: new Date(now.getTime() + CODE_CARD_OPEN_MS), fence: { increment: 1 } },
  });
}

/**
 * A card as answered: whatever the relay found or noted for it is settled, and an answer the relay
 * typed says the code came from a text. Only the relay's own answer writer returns `filledFrom`.
 */
export function answeredCodeCard(
  block: Extract<MessageBlock, { kind: "ask" }>,
  answer: CodeCardAnswer | undefined,
): Extract<MessageBlock, { kind: "ask" }> {
  const { codeOffer: _offer, codeNote: _note, ...rest } = block;
  return answer?.filledFrom ? { ...rest, filledFrom: answer.filledFrom } : rest;
}
