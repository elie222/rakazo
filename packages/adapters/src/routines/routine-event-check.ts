import { withAbort } from "@rakazo/core";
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
 * Up to `max` routines without a description or whose description the event fits. A check that
 * fails or cannot tell starts the routine.
 */
export async function routinesFittingEvent<T extends { id: string; eventFilters: unknown }>(
  judge: RoutineEventJudge | undefined,
  bot: RoutineEventQuestion["bot"],
  routines: readonly T[],
  source: "webhook" | "email",
  payload: Record<string, unknown>,
  max: number,
): Promise<T[]> {
  const starts = async (routine: T) => {
    const description = storedRoutineFilter(routine, source)?.description;
    if (!description) return true;
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS[source]);
    const question = { bot, description, event: JSON.stringify(payload), signal };
    const fits =
      judge && (await bestEffort("check routine event", withAbort(judge.fits(question), signal)));
    if (fits === undefined)
      getLogger().warn("routine event started unchecked", { routineId: routine.id });
    if (fits === false)
      getLogger().info("routine event did not fit its description", { routineId: routine.id });
    return fits !== false;
  };
  const starting = await Promise.all(routines.map(starts));
  return routines.filter((_, at) => starting[at]).slice(0, max);
}
