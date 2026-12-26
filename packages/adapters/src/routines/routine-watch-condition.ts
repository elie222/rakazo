import { JsonColumnMismatchError } from "@rakazo/db";
import { startRoutinesForEvent } from "./routine-event-check.js";
import { severalChangesNote } from "./routine-event-check.prompt.js";
import { storedRoutineFilter } from "./routine-triggers.js";
import type { RoutineWatchDeps, RoutineWatchOutcome, RoutineWatchTarget } from "./routine-watch.js";
import { mcpEventPayloads } from "./routine-watch.prompt.js";
import { requireCurrentWatch, StaleWatch } from "./routine-watch-binding.js";
import { RoutineWatchError } from "./routine-watch-errors.js";
import { NO_FITTING_CHANGE } from "./routine-watch-reading.js";

/**
 * A change as the routine's description lets it through: unchanged when it does not fit. A routine
 * edited or turned off during the check drops out, as its schedule no longer stands.
 */
export async function fittingChange(
  deps: RoutineWatchDeps,
  routine: RoutineWatchTarget,
  description: string | undefined,
  outcome: RoutineWatchOutcome,
  scheduledAt: Date | undefined,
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
      again: async () => {
        await requireCurrentWatch(deps.prisma, routine, scheduledAt);
        return matched;
      },
    },
    start: async (batch) => batch,
  });
  if (paused) throw new StaleWatch();
  const [batch] = started;
  if (!batch) {
    return {
      ...outcome,
      changed: false,
      state: { ...outcome.state, outcome: "unchanged", detail: NO_FITTING_CHANGE },
    };
  }
  const note = batch.note ?? (changes.length > 1 ? severalChangesNote(description) : undefined);
  return { ...outcome, ...(note ? { note: `\n\n${note}` } : {}) };
}

/** The watch's condition; one that cannot be read pauses the routine rather than being skipped. */
export function watchFilter(routine: RoutineWatchTarget) {
  try {
    return storedRoutineFilter(routine, "watch");
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    throw new RoutineWatchError("The routine's conditions cannot be read.");
  }
}
