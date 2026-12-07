import type { RealtimeFanout } from "@rakazo/adapter-kit";
import type { CodeCardAnswer, LabFeature, MessageBlock } from "@rakazo/contracts";
import { hasLab, resolveLabs } from "@rakazo/contracts";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Prisma } from "../database/client.js";
import { spaceIsShared } from "../spaces/space-members.js";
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
 * Whether the person started this run themselves: a chat message from them, or a follow-up of
 * one. Anything a schedule, another bot, a group or an outside message started could be steered
 * by someone else.
 */
export async function startedByPerson(
  db: Pick<Prisma.TransactionClient, "message">,
  run: { trigger: string; userId: string; sourceMessageId: string | null },
): Promise<boolean> {
  if (run.trigger === "user") return true;
  if (run.trigger !== "follow_up" || !run.sourceMessageId) return false;
  const source = await db.message.findFirst({
    where: { id: run.sourceMessageId },
    select: { role: true, authorUserId: true },
  });
  return source?.role === "user" && source.authorUserId === run.userId;
}

/**
 * A code card follows a complete saved-login fill and the person's relay is on (paired, and texted
 * codes on in Labs): keep the bot's computer for the run while the card is open, so none of the
 * bot's other runs can use the page between the login and the code. Called in the pause
 * transaction, just after its leases expired; the rows still naming this run are the computers it
 * last held, which no other run took since. The fence moves on, so the paused attempt's own release
 * leaves the hold, and the run takes the lease back when it resumes. An ignored card keeps the
 * bot's computer work waiting until it closes.
 */
export async function holdComputerForCodeCard(
  tx: Pick<
    Prisma.TransactionClient,
    | "textedCodeRelay"
    | "user"
    | "runLoginFill"
    | "computerExecutionLease"
    | "run"
    | "message"
    | "spaceMember"
  >,
  run: { id: string; userId: string },
  origin: string,
  options: { now?: Date; deploymentLabs?: readonly LabFeature[] } = {},
): Promise<void> {
  const now = options.now ?? new Date();
  // Only a card a relay may fill keeps the computer: in a run the person started, in a Space of
  // their own, as the delivery gates require.
  const relay = await tx.textedCodeRelay.findUnique({
    where: { userId: run.userId },
    select: { revokedAt: true },
  });
  if (!relay || relay.revokedAt) return;
  const user = await tx.user.findUnique({ where: { id: run.userId }, select: { labs: true } });
  if (!hasLab(resolveLabs(user?.labs, options.deploymentLabs), "texted_codes")) return;
  const started = await tx.run.findUnique({
    where: { id: run.id },
    select: { trigger: true, userId: true, sourceMessageId: true, spaceId: true },
  });
  if (!started || !(await startedByPerson(tx, started))) return;
  if (await spaceIsShared(tx, started.spaceId)) return;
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
  const { codeOffer: _offer, ...rest } = block;
  return answer?.filledFrom ? { ...rest, filledFrom: answer.filledFrom } : rest;
}
