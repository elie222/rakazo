import { FIRST_BOT_SPAWN_KEY } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { Experiments } from "../analytics/experiments.js";

const OFFER_WINDOW_MS = 72 * 60 * 60 * 1000;

/** Whether this turn may offer to turn the person's first task into their first routine. */
export async function firstRoutineOfferOpen(
  deps: {
    prisma: Pick<PrismaClient, "routine">;
    experiments?: Pick<Experiments, "variant">;
    now?: () => Date;
  },
  input: {
    bot: { id: string; spawnKey: string | null; createdAt: Date };
    userId: string;
    trigger: string;
    ownerStartedRun: boolean;
  },
): Promise<boolean> {
  if (
    input.bot.spawnKey !== FIRST_BOT_SPAWN_KEY ||
    input.trigger !== "user" ||
    !input.ownerStartedRun ||
    deps.experiments?.variant("first-routine-offer", input.userId) !== "offer"
  )
    return false;
  const now = deps.now?.() ?? new Date();
  if (now.getTime() - input.bot.createdAt.getTime() > OFFER_WINDOW_MS) return false;
  const routine = await deps.prisma.routine.findFirst({
    where: { botId: input.bot.id },
    select: { id: true },
  });
  return !routine;
}
