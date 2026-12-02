export const ROUTINE_RUN_HIDDEN_TOOLS: ReadonlySet<string> = new Set(["schedule_update"]);

export function filterBuiltinToolsForRun<T extends { name: string }>(
  tools: T[],
  runTrigger: string,
): T[] {
  return runTrigger === "routine"
    ? tools.filter((tool) => !ROUTINE_RUN_HIDDEN_TOOLS.has(tool.name))
    : tools;
}

/** Keep cross-bot messaging thread-specific while exposing schedules in DMs and groups. */
export function filterBuiltinToolsForThread<T extends { name: string }>(
  tools: T[],
  groupId: string | null | undefined,
): T[] {
  return tools.filter(
    (tool) =>
      // In a group the room is the shared surface: hand the stage to a member
      // rather than starting a private thread off to one side.
      !groupId || tool.name !== "message_bot",
  );
}

export type ResolvedSchedule =
  | { ok: true; cron: string; nextRunAt: Date; oneShot: boolean }
  | { ok: false; error: string };

/**
 * Providers sometimes serialize omitted optional tool fields as null or an empty
 * string. Treat those values as absent, while preserving numeric zero so the
 * normal validation can reject an invalid zero interval/delay with a useful
 * error instead of reporting two schedule modes at once.
 */
export function isScheduleValueProvided(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  return typeof value !== "string" || value.trim().length > 0;
}

/** The timing fields every schedule tool takes; only schedule_create also takes `watch`. */
export const SCHEDULE_TIMING_FIELDS = [
  "cron",
  "every",
  "unit",
  "runAt",
  "delayMinutes",
  "delaySeconds",
] as const;

/** A schedule tool call's timing arguments and `startAt`, before blanks are dropped. */
export function scheduleTimingArgs(args: Record<string, unknown>) {
  return {
    cron: args.cron,
    every: args.every,
    unit: args.unit,
    runAt: args.runAt,
    delayMinutes: args.delayMinutes,
    delaySeconds: args.delaySeconds,
    startAt: args.startAt,
  };
}

export function compactScheduleInput(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).filter(([, value]) => isScheduleValueProvided(value)),
  );
}
