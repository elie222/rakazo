export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** Half-open local-time interval `[startMinutes, endMinutes)` within one weekday. */
export interface WeeklyTimeBlock {
  weekday: Weekday;
  startMinutes: number;
  endMinutes: number;
}

export type AccountScheduleSetting =
  | { mode: "none" }
  | { mode: "custom"; blocks: readonly WeeklyTimeBlock[] };

export type ChildScheduleSetting =
  | { mode: "inherit" }
  | { mode: "none" }
  | { mode: "custom"; blocks: readonly WeeklyTimeBlock[] };

export interface EffectiveNotificationSchedule {
  source: "account" | "space" | "bot";
  mode: "none" | "custom";
  blocks: readonly WeeklyTimeBlock[];
}

const WEEKDAY_INDEX: Record<string, Weekday> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/**
 * Validate a weekly time block (`0 <= startMinutes < endMinutes <= 1440`).
 */
export function isValidWeeklyTimeBlock(block: WeeklyTimeBlock): boolean {
  return (
    Number.isInteger(block.weekday) &&
    block.weekday >= 0 &&
    block.weekday <= 6 &&
    Number.isInteger(block.startMinutes) &&
    Number.isInteger(block.endMinutes) &&
    block.startMinutes >= 0 &&
    block.endMinutes <= 1440 &&
    block.startMinutes < block.endMinutes
  );
}

/**
 * Resolve the effective notification schedule using most-specific-override inheritance (#6816).
 * A custom schedule replaces its parent's plan in full.
 */
export function resolveEffectiveNotificationSchedule(input: {
  account: AccountScheduleSetting;
  space?: ChildScheduleSetting;
  bot?: ChildScheduleSetting;
}): EffectiveNotificationSchedule {
  if (input.bot && input.bot.mode !== "inherit") {
    return {
      source: "bot",
      mode: input.bot.mode,
      blocks: input.bot.mode === "custom" ? input.bot.blocks : [],
    };
  }
  if (input.space && input.space.mode !== "inherit") {
    return {
      source: "space",
      mode: input.space.mode,
      blocks: input.space.mode === "custom" ? input.space.blocks : [],
    };
  }
  return {
    source: "account",
    mode: input.account.mode,
    blocks: input.account.mode === "custom" ? input.account.blocks : [],
  };
}

function localWeekdayAndMinutes(
  instant: Date,
  timeZone: string,
): { weekday: Weekday; minutes: number } {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(instant);
  const weekdayLabel = parts.find((part) => part.type === "weekday")?.value ?? "Sun";
  const hour = Number(parts.find((part) => part.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((part) => part.type === "minute")?.value ?? 0);
  return {
    weekday: WEEKDAY_INDEX[weekdayLabel] ?? 0,
    minutes: hour * 60 + minute,
  };
}

/**
 * Evaluate whether notifications are permitted at `instant` in `timeZone`.
 * Uses half-open `[startMinutes, endMinutes)` intervals so `16:59` passes and `17:00` is quiet.
 */
export function isAllowedByNotificationSchedule(
  schedule: Pick<EffectiveNotificationSchedule, "mode" | "blocks">,
  instant: Date,
  timeZone: string,
): boolean {
  if (schedule.mode === "none") return true;
  if (schedule.blocks.length === 0) return false;
  const { weekday, minutes } = localWeekdayAndMinutes(instant, timeZone);
  return schedule.blocks.some(
    (block) =>
      isValidWeeklyTimeBlock(block) &&
      block.weekday === weekday &&
      minutes >= block.startMinutes &&
      minutes < block.endMinutes,
  );
}
