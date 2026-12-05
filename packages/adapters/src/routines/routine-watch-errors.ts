/** Thrown when a check cannot be completed; the routine is paused and the bot says why. */
export class RoutineWatchError extends Error {}

/** Thrown when a check cannot run yet for a passing reason; it is retried shortly, not paused. */
export class RoutineWatchRetry extends Error {}

/**
 * Thrown when an integration could not be read. Nothing tells a passing outage from a fault the
 * user has to fix, so the routine pauses only when its next check fails too.
 */
export class RoutineWatchToolFailure extends RoutineWatchError {}
