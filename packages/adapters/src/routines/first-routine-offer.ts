import { FIRST_BOT_SPAWN_KEY } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { Experiments } from "../analytics/experiments.js";

const OFFER_WINDOW_MS = 72 * 60 * 60 * 1000;

type OfferDeps = {
  prisma: Pick<PrismaClient, "routine">;
  experiments?: Pick<Experiments, "variant">;
  now?: () => Date;
};
type OfferTurn = {
  bot: { id: string; spawnKey: string | null; createdAt: Date };
  userId: string;
  trigger: string;
  ownerStartedRun: boolean;
};

/**
 * A person's own turn with their first bot in its first days, before it has a routine: when the
 * offer test may offer one, and in either variant, what a routine made then is counted as.
 */
export async function firstBotEarlyTurn(deps: OfferDeps, input: OfferTurn): Promise<boolean> {
  if (input.bot.spawnKey !== FIRST_BOT_SPAWN_KEY || input.trigger !== "user") return false;
  if (!input.ownerStartedRun) return false;
  const now = deps.now?.() ?? new Date();
  if (now.getTime() - input.bot.createdAt.getTime() > OFFER_WINDOW_MS) return false;
  const routine = await deps.prisma.routine.findFirst({
    where: { botId: input.bot.id },
    select: { id: true },
  });
  return !routine;
}

/** Whether this turn may offer to turn the person's first task into their first routine. */
export async function firstRoutineOfferOpen(deps: OfferDeps, input: OfferTurn): Promise<boolean> {
  return (
    deps.experiments?.variant("first-routine-offer", input.userId) === "offer" &&
    firstBotEarlyTurn(deps, input)
  );
}
