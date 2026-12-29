export const ROUTINE_SCHEDULE_DELAY_GRACE_MS = 5 * 60_000;
export const ROUTINE_SCHEDULE_DELAY_COOLDOWN_MS = 60 * 60_000;

/** A stale dispatch time is not proof that the worker is offline or the previous run failed. */
export function routineScheduleDelayed(
  routine: { active: boolean; nextRunAt: number | null },
  now = Date.now(),
  graceMs = ROUTINE_SCHEDULE_DELAY_GRACE_MS,
): boolean {
  // Allow normal dispatch latency and a short deployment/startup gap.
  return (
    routine.active &&
    routine.nextRunAt !== null &&
    Number.isFinite(routine.nextRunAt) &&
    Number.isFinite(now) &&
    Number.isFinite(graceMs) &&
    graceMs >= 0 &&
    now - routine.nextRunAt > graceMs
  );
}

export interface RoutineScheduleDelayCandidate {
  id: string;
  name: string;
  active: boolean;
  nextRunAt: number | null;
}

export interface RoutineScheduleDelayEpisode {
  nextRunAt: number;
  notifiedAt: number;
}

export interface RoutineScheduleDelayAlert {
  routineId: string;
  name: string;
  nextRunAt: number;
  delayedByMs: number;
  episodeKey: string;
}

/**
 * Evaluates delayed routines against per-routine episode state so each overdue
 * dispatch notifies at most once, respects cooldown between consecutive episodes,
 * and clears episode state automatically after dispatch recovers.
 */
export function routineScheduleDelayAlerts(
  routines: readonly RoutineScheduleDelayCandidate[],
  previousState: ReadonlyMap<string, RoutineScheduleDelayEpisode>,
  options: {
    now?: number;
    graceMs?: number;
    cooldownMs?: number;
  } = {},
): {
  alerts: RoutineScheduleDelayAlert[];
  nextState: Map<string, RoutineScheduleDelayEpisode>;
} {
  const now = options.now ?? Date.now();
  const graceMs = options.graceMs ?? ROUTINE_SCHEDULE_DELAY_GRACE_MS;
  const cooldownMs = options.cooldownMs ?? ROUTINE_SCHEDULE_DELAY_COOLDOWN_MS;
  const alerts: RoutineScheduleDelayAlert[] = [];
  const nextState = new Map<string, RoutineScheduleDelayEpisode>();

  for (const routine of routines) {
    if (!routineScheduleDelayed(routine, now, graceMs) || routine.nextRunAt === null) {
      continue;
    }
    const previous = previousState.get(routine.id);
    if (previous && previous.nextRunAt === routine.nextRunAt) {
      nextState.set(routine.id, previous);
      continue;
    }
    if (previous && now - previous.notifiedAt < cooldownMs) {
      nextState.set(routine.id, previous);
      continue;
    }
    const delayedByMs = now - routine.nextRunAt;
    nextState.set(routine.id, { nextRunAt: routine.nextRunAt, notifiedAt: now });
    alerts.push({
      routineId: routine.id,
      name: routine.name,
      nextRunAt: routine.nextRunAt,
      delayedByMs,
      episodeKey: `${routine.id}:${routine.nextRunAt}`,
    });
  }

  return { alerts, nextState };
}
