import { randomUUID } from "node:crypto";
import { withAbort } from "@rakazo/core";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { recordSkippedEvent } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { storedRoutineFilter } from "./routine-triggers.js";

export type RoutineEventQuestion = {
  bot: { id: string; spaceId: string; userId: string };
  description: string;
  event: string;
  signal: AbortSignal;
};

export interface RoutineEventJudge {
  /** Whether the event fits the description; undefined when it cannot tell. */
  fits(question: RoutineEventQuestion): Promise<boolean | undefined>;
}

/** A webhook's sender waits for the answer and often gives up after 5 seconds; a mail relay waits. */
const CHECK_TIMEOUT_MS = { webhook: 4_000, email: 20_000 };

/**
 * Up to `max` routines without a description or whose description the event fits. An event that does
 * not fit is saved for the routine's owner before it is dropped. A check that fails or cannot tell
 * starts the routine.
 */
export async function routinesFittingEvent<T extends { id: string; eventFilters: unknown }>(
  deps: {
    prisma: PrismaClient;
    eventJudge?: RoutineEventJudge;
    events: Partial<Pick<ThreadEvents, "publishSpaceChange">>;
  },
  bot: RoutineEventQuestion["bot"],
  routines: readonly T[],
  event: {
    source: "webhook" | "email";
    key: string | undefined;
    payload: Record<string, unknown>;
  },
  max: number,
): Promise<T[]> {
  const starts = async (routine: T) => {
    const description = storedRoutineFilter(routine, event.source)?.description;
    if (!description) return true;
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS[event.source]);
    const question = { bot, description, event: JSON.stringify(event.payload), signal };
    const fits =
      deps.eventJudge &&
      (await bestEffort("check routine event", withAbort(deps.eventJudge.fits(question), signal)));
    if (fits === undefined)
      getLogger().warn("routine event started unchecked", { routineId: routine.id });
    if (fits !== false) return true;
    // Dropped only once its owner can see it.
    const saved = await bestEffort(
      "save skipped routine event",
      recordSkippedEvent(
        deps.prisma,
        { routineId: routine.id, spaceId: bot.spaceId, userId: bot.userId },
        {
          key: event.key ?? randomUUID(),
          text: Object.entries(event.payload)
            .map(([name, value]) =>
              typeof value === "string" ? `${name}: ${value}` : `${name}: ${JSON.stringify(value)}`,
            )
            .join("\n"),
        },
        new Date(),
      ).then(() => true),
    );
    if (!saved) return true;
    await bestEffort(
      "publish skipped routine event",
      deps.events.publishSpaceChange?.(bot.spaceId, "runs"),
    );
    return false;
  };
  const starting = await Promise.all(routines.map(starts));
  return routines.filter((_, at) => starting[at]).slice(0, max);
}
