import type { RoutineEventFilter, RoutineWatch } from "@autobots/contracts";
import { ROUTINE_WATCH_MIN_MINUTES, RoutineWatchSchema } from "@autobots/contracts";
import { toolWatchFilter } from "../routines/routine-triggers.js";
import { stableStringify } from "../routines/routine-watch-reading.js";

/** The watch of a `schedule_create` call, which takes no other timing. */
export function scheduleWatch(schedule: Record<string, unknown>):
  | {
      success: true;
      data: RoutineWatch;
      filter?: RoutineEventFilter;
      raw: Partial<RoutineWatch> & { contains?: unknown; where?: unknown };
    }
  | { success: false; error: string } {
  const others = Object.keys(schedule).filter((key) => key !== "watch");
  if (others.length) {
    const named =
      others.length > 1 ? `${others.slice(0, -1).join(", ")} or ${others.at(-1)}` : others[0];
    return {
      success: false,
      error: `A watch takes no schedule: it checks every watch.everyMinutes minutes (${ROUTINE_WATCH_MIN_MINUTES} to 1440). Call again without ${named}.`,
    };
  }
  // Some models send the object as JSON text; take it either way.
  let raw = schedule.watch;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return {
        success: false,
        error: 'watch must be an object like {"kind":"files","paths":["inbox/"]}.',
      };
    }
  }
  const parsed = RoutineWatchSchema.safeParse(raw);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues.map((issue) => issue.message).join("; ") };
  }
  const condition = toolWatchFilter(raw, parsed.data);
  if ("error" in condition) return { success: false, error: condition.error };
  return { success: true, data: parsed.data, ...condition, raw: raw as Partial<RoutineWatch> };
}

export function mcpWatchEdit(
  input: unknown,
  watch: RoutineWatch | null,
  currentFilter?: RoutineEventFilter,
):
  | { error: string }
  | {
      watch: RoutineWatch | null;
      eventChanged?: boolean;
      filters?: { watch?: RoutineEventFilter };
    } {
  if (input === undefined) return { watch };
  const parsed = scheduleWatch({ watch: input });
  if (!parsed.success) return { error: parsed.error };
  if (watch?.kind !== "mcp" || parsed.data.kind !== "mcp") {
    return { error: "Editing the event source requires an existing MCP event watch." };
  }
  const { raw } = parsed;
  const next = {
    ...parsed.data,
    everyMinutes: raw.everyMinutes ?? watch.everyMinutes,
    loud: raw.loud ?? watch.loud,
  };
  const eventChanged = stableStringify(next.mcpEvent) !== stableStringify(watch.mcpEvent);
  const filters =
    (Object.hasOwn(raw, "contains") || Object.hasOwn(raw, "where")) &&
    stableStringify(parsed.filter) !== stableStringify(currentFilter)
      ? { watch: parsed.filter }
      : undefined;
  return { watch: next, eventChanged, filters };
}
