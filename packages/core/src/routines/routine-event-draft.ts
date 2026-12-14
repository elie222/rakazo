import type {
  RoutineEventFilters,
  RoutineEventTrigger,
  RoutineEventWhere,
} from "@autobots/contracts";
import { ROUTINE_EVENT_TRIGGERS, RoutineEventContainsSchema } from "@autobots/contracts";

export function eventContainsText(filters: RoutineEventFilters, trigger: RoutineEventTrigger) {
  return filters[trigger]?.contains?.join(", ") ?? "";
}

/** Preserve untouched phrases, including those with a comma set by a bot. Field conditions
 * come from the saved routine and the editor can keep or remove them. */
export function buildRoutineEventFilters({
  active,
  saved,
  text,
  fields,
}: {
  active: Record<RoutineEventTrigger, boolean>;
  saved: RoutineEventFilters;
  text: Partial<Record<RoutineEventTrigger, string>>;
  fields: Partial<Record<RoutineEventTrigger, RoutineEventWhere>>;
}): { filters: RoutineEventFilters; edited: boolean } | { invalidPhrases: true } {
  const filters: RoutineEventFilters = {};
  let edited = false;
  for (const trigger of ROUTINE_EVENT_TRIGGERS) {
    if (!active[trigger]) continue;
    const previous = saved[trigger];
    const previousText = eventContainsText(saved, trigger);
    const nextText = text[trigger] ?? previousText;
    let contains = previous?.contains;
    if (nextText !== previousText) {
      edited = true;
      const phrases = [
        ...new Set(
          nextText
            .split(",")
            .map((phrase) => phrase.trim())
            .filter(Boolean),
        ),
      ];
      if (!RoutineEventContainsSchema.safeParse(phrases).success) return { invalidPhrases: true };
      contains = phrases.length ? phrases : undefined;
    }
    const where = fields[trigger] ?? previous?.where;
    if (Object.keys(where ?? {}).length !== Object.keys(previous?.where ?? {}).length)
      edited = true;
    if (contains || (where && Object.keys(where).length)) {
      filters[trigger] = {
        ...(contains ? { contains } : {}),
        ...(where && Object.keys(where).length ? { where } : {}),
      };
    }
  }
  return { filters, edited };
}
