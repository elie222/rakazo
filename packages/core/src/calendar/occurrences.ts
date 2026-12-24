import { CronDate } from "croner";
import { validTimezoneOrUtc } from "../primitives/time.js";
import {
  cronRunsAfter,
  InvalidRecurringCronError,
  isOneShotRoutineCrons,
  nextDayIntervalDate,
  unevenInterval,
} from "../routines/schedule.js";

interface CalendarRoutineInput {
  id: string;
  botId: string;
  name: string;
  crons: readonly string[];
  timezone: string;
  active: boolean;
  nextRunAt: Date | null;
  endsAt: Date | null;
  createdAt?: Date | null;
}

interface CalendarRoutineOccurrence {
  routineId: string;
  botId: string;
  title: string;
  startsAt: Date;
}

const SINGLE_INT = /^\d+$/;
const MAX_OCCURRENCES_PER_ROUTINE = 400;

function isAtMostOncePerDayCron(cron: string): boolean {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [minute, hour] = parts;
  if (!minute || !hour) return false;
  if (!SINGLE_INT.test(minute) || !SINGLE_INT.test(hour)) return false;
  const minVal = Number(minute);
  const hourVal = Number(hour);
  return minVal >= 0 && minVal <= 59 && hourVal >= 0 && hourVal <= 23;
}

function dayKey(date: Date, timezone: string): string {
  const parts = new CronDate(date, timezone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/**
 * Projects one-off and at-most-once-a-day active routines into calendar occurrences within [from, to).
 * Event-triggered routines (no crons) and high-frequency schedules (hourly, every-N-minutes,
 * multiple times per day) are excluded so the calendar stays calm.
 */
export function calendarOccurrences(
  routine: CalendarRoutineInput,
  from: Date,
  to: Date,
  maxOccurrences = MAX_OCCURRENCES_PER_ROUTINE,
): CalendarRoutineOccurrence[] {
  const cap = Math.min(Math.max(0, maxOccurrences), MAX_OCCURRENCES_PER_ROUTINE);
  if (cap === 0 || !routine.active) return [];
  if (to.getTime() <= from.getTime()) return [];

  const crons = routine.crons.map((c) => c.trim()).filter(Boolean);
  if (crons.length === 0) return [];

  const endsAtMs = routine.endsAt ? routine.endsAt.getTime() : null;

  if (isOneShotRoutineCrons(crons)) {
    const at = routine.nextRunAt;
    if (!at) return [];
    const ms = at.getTime();
    if (ms < from.getTime() || ms >= to.getTime()) return [];
    if (endsAtMs !== null && ms > endsAtMs) return [];
    return [{ routineId: routine.id, botId: routine.botId, title: routine.name, startsAt: at }];
  }

  if (!crons.every(isAtMostOncePerDayCron)) return [];

  const timezone = validTimezoneOrUtc(routine.timezone);
  const effectiveFromMs = routine.createdAt
    ? Math.max(from.getTime(), routine.createdAt.getTime())
    : from.getTime();
  const limitMs = endsAtMs !== null ? Math.min(to.getTime(), endsAtMs + 1) : to.getTime();
  if (limitMs <= effectiveFromMs) return [];

  // Minute and hour intervals are excluded above, so only a day interval is left.
  const interval = crons.length === 1 ? unevenInterval(crons[0]!) : undefined;
  const anchor = routine.nextRunAt;

  const dates: Date[] = [];
  const seenDays = new Set<string>();
  const seenInstants = new Set<number>();

  for (const expr of crons) {
    let runAfter: (from: Date) => Date;
    try {
      // The scheduler's own rule, so a run a clock change moves shows when it happens.
      runAfter = cronRunsAfter(expr, timezone);
    } catch (error) {
      if (error instanceof InvalidRecurringCronError) continue;
      throw error;
    }
    // Start 1ms before `effectiveFrom` so an occurrence landing exactly on it is included.
    let cursor = new Date(effectiveFromMs - 1);
    while (dates.length < cap) {
      let next: Date;
      try {
        next =
          interval && anchor
            ? nextDayIntervalDate(interval.n, anchor, cursor, timezone)
            : runAfter(cursor);
      } catch (error) {
        if (error instanceof InvalidRecurringCronError) break;
        throw error;
      }
      const ms = next.getTime();
      if (ms >= limitMs) break;
      if (ms >= effectiveFromMs && !seenInstants.has(ms)) {
        const key = dayKey(next, timezone);
        if (seenDays.has(key)) {
          // Multiple runs on the same local day across combined crons -> exclude routine.
          return [];
        }
        seenDays.add(key);
        seenInstants.add(ms);
        dates.push(next);
      }
      cursor = next;
    }
  }

  dates.sort((a, b) => a.getTime() - b.getTime());
  return dates.map((startsAt) => ({
    routineId: routine.id,
    botId: routine.botId,
    title: routine.name,
    startsAt,
  }));
}
