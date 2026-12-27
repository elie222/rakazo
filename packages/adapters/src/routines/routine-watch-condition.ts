import { JsonColumnMismatchError } from "@rakazo/db";
import { startRoutinesForEvent } from "./routine-event-check.js";
import { severalChangesNote } from "./routine-event-check.prompt.js";
import { storedWatchFilter } from "./routine-triggers.js";
import type { RoutineWatchDeps, RoutineWatchOutcome, RoutineWatchTarget } from "./routine-watch.js";
import { mcpEventPayloads } from "./routine-watch.prompt.js";
import { StaleWatch } from "./routine-watch-binding.js";
import { RoutineWatchError } from "./routine-watch-errors.js";
import { NO_FITTING_CHANGE } from "./routine-watch-reading.js";

/**
 * A change as the routine's description lets it through: unchanged when it does not fit.
 */
export async function fittingChange(
  deps: RoutineWatchDeps,
  routine: RoutineWatchTarget,
  description: string | undefined,
  outcome: RoutineWatchOutcome,
): Promise<RoutineWatchOutcome> {
  if (!outcome.changed || !description) return outcome;
  const changes = outcome.batch
    ? mcpEventPayloads(outcome.batch.events)
    : (outcome.changes ?? [outcome.state.detail]);
  const matched = [{ id: routine.id, name: routine.name ?? "", description }];
  const { started, paused } = await startRoutinesForEvent(deps, {
    bot: { id: routine.botId, spaceId: routine.spaceId, userId: routine.userId },
    event: { source: "watch", payload: { changes } },
    routines: {
      matched,
      // Whoever claims the check compares the whole trigger, so one edited meanwhile starts nothing.
      again: async () => matched,
    },
    start: async (batch) => batch,
  });
  if (paused) throw new StaleWatch();
  if (!started) {
    return {
      ...outcome,
      changed: false,
      state: { ...outcome.state, outcome: "unchanged", detail: NO_FITTING_CHANGE },
    };
  }
  const note = started.note ?? (changes.length > 1 ? severalChangesNote(description) : undefined);
  return { ...outcome, ...(note ? { note: `\n\n${note}` } : {}) };
}

/** The watch's condition; one that cannot be read pauses the routine rather than being skipped. */
export function watchFilter(routine: RoutineWatchTarget) {
  try {
    return storedWatchFilter(routine);
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    throw new RoutineWatchError("The routine's conditions cannot be read.");
  }
}
