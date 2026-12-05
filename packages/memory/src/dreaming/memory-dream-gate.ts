import { validTimezoneOrUtc, wallClock } from "@rakazo/core";
import {
  DREAM_COLD_START_DAYS,
  DREAM_COOLDOWN_MS,
  DREAM_EMERGENCY_COOLDOWN_MS,
  DREAM_EMERGENCY_OCCUPANCY_RATIO,
  DREAM_FAILURE_BACKOFF_MS,
  DREAM_MIN_NEW_MESSAGES,
  DREAM_NIGHT_END_HOUR,
  DREAM_NIGHT_START_HOUR,
  DREAM_REPEATED_FAILURE_BACKOFF_MS,
  DREAM_REPEATED_FAILURE_THRESHOLD,
} from "./memory-dream-constants.js";

const DAY_MS = 86_400_000;
const EFFECTIVE_STATUSES = new Set(["applied", "noop", "reverted"]);
const FAILURE_STATUSES = new Set(["failed", "rejected"]);

export interface DreamGateRunSummary {
  status: string;
  createdAt: Date;
}

export type DreamGateDecision =
  | { action: "run"; triggerReason: "nightly" | "emergency_capacity" }
  | { action: "expiry_only" }
  | { action: "skip"; skipReason: string };

export interface BotDreamGateInput {
  now: Date;
  timezone?: string | null;
  archived: boolean;
  memoryReview: boolean;
  disabledBuiltinTools: readonly string[];
  spacePausedOrDeleted?: boolean;
  hasThread: boolean;
  hasModelAccess: boolean;
  recentRuns: readonly DreamGateRunSummary[];
  lastEffectiveRunAt?: Date | null;
  newMessageCount: number;
  l1UsedBytes: number;
  l1MaxBytes: number;
  hasHotspotCandidate: boolean;
  hasEndsWhenCandidate: boolean;
  hasExpiredCandidate: boolean;
}

export interface SharedDreamGateInput {
  now: Date;
  timezone?: string | null;
  spacePausedOrDeleted?: boolean;
  hasEnabledBot: boolean;
  hasModelAccess: boolean;
  recentRuns: readonly DreamGateRunSummary[];
  lastEffectiveRunAt?: Date | null;
  l1UsedBytes: number;
  l1MaxBytes: number;
  hasModifiedSharedEntries: boolean;
  hasHotspotCandidate: boolean;
  pendingSignalCount: number;
  hasExpiredCandidate: boolean;
}

/** Checks whether `now` falls inside owner-local `[02:00, 05:00)` using `@rakazo/core` timezone helpers. */
export function isInDreamNightWindow(now: Date, timezone?: string | null): boolean {
  const zone = validTimezoneOrUtc(timezone ?? "UTC");
  const local = wallClock(now, zone);
  const hour = Number(local.slice(11, 13));
  return hour >= DREAM_NIGHT_START_HOUR && hour < DREAM_NIGHT_END_HOUR;
}

/** Computes the 7-day lookback cutoff for first-ever cold-start Bot Pass runs. */
export function computeColdStartCutoff(now: Date): Date {
  return new Date(now.getTime() - DREAM_COLD_START_DAYS * DAY_MS);
}

/**
 * Computes failure backoff from recent runs:
 * 24h after 1-2 consecutive leading `failed`/`rejected` runs, 7d after `>= 3`.
 */
export function computeFailureBackoffUntil(
  recentRuns: readonly DreamGateRunSummary[],
): Date | null {
  if (recentRuns.length === 0) return null;
  const sorted = [...recentRuns].sort(
    (left, right) => right.createdAt.getTime() - left.createdAt.getTime(),
  );
  let consecutiveFailures = 0;
  for (const run of sorted) {
    if (!FAILURE_STATUSES.has(run.status)) break;
    consecutiveFailures += 1;
  }
  if (consecutiveFailures === 0) return null;
  const latestFailureMs = sorted[0]!.createdAt.getTime();
  const backoffMs =
    consecutiveFailures >= DREAM_REPEATED_FAILURE_THRESHOLD
      ? DREAM_REPEATED_FAILURE_BACKOFF_MS
      : DREAM_FAILURE_BACKOFF_MS;
  return new Date(latestFailureMs + backoffMs);
}

function resolveLastEffectiveRunAt(
  recentRuns: readonly DreamGateRunSummary[],
  explicitLastEffectiveRunAt?: Date | null,
): Date | null {
  if (explicitLastEffectiveRunAt !== undefined) return explicitLastEffectiveRunAt;
  let latest: Date | null = null;
  for (const run of recentRuns) {
    if (!EFFECTIVE_STATUSES.has(run.status)) continue;
    if (!latest || run.createdAt.getTime() > latest.getTime()) {
      latest = run.createdAt;
    }
  }
  return latest;
}

/** Pure trigger-gate evaluator for Bot Pass (`scope = "bot"`). */
export function evaluateBotDreamGate(input: BotDreamGateInput): DreamGateDecision {
  if (input.archived) return { action: "skip", skipReason: "bot_archived" };
  if (!input.memoryReview) return { action: "skip", skipReason: "memory_review_disabled" };
  if (input.disabledBuiltinTools.includes("remember")) {
    return { action: "skip", skipReason: "remember_tool_disabled" };
  }
  if (input.spacePausedOrDeleted) return { action: "skip", skipReason: "space_unavailable" };
  if (!input.hasThread) return { action: "skip", skipReason: "missing_thread" };
  if (!input.hasModelAccess) return { action: "skip", skipReason: "no_model_access" };

  const backoffUntil = computeFailureBackoffUntil(input.recentRuns);
  if (backoffUntil && input.now.getTime() < backoffUntil.getTime()) {
    return { action: "skip", skipReason: "failure_backoff" };
  }

  const lastEffective = resolveLastEffectiveRunAt(input.recentRuns, input.lastEffectiveRunAt);
  const elapsedMs = lastEffective ? input.now.getTime() - lastEffective.getTime() : Infinity;
  const occupancyRatio = input.l1MaxBytes > 0 ? input.l1UsedBytes / input.l1MaxBytes : 0;

  if (
    occupancyRatio >= DREAM_EMERGENCY_OCCUPANCY_RATIO &&
    elapsedMs >= DREAM_EMERGENCY_COOLDOWN_MS &&
    input.newMessageCount >= 1
  ) {
    return { action: "run", triggerReason: "emergency_capacity" };
  }

  const inNightWindow = isInDreamNightWindow(input.now, input.timezone);
  const hasActivity =
    input.newMessageCount >= DREAM_MIN_NEW_MESSAGES ||
    (input.newMessageCount >= 1 && (input.hasHotspotCandidate || input.hasEndsWhenCandidate));

  if (inNightWindow && elapsedMs >= DREAM_COOLDOWN_MS && hasActivity) {
    return { action: "run", triggerReason: "nightly" };
  }

  if (input.hasExpiredCandidate) {
    return { action: "expiry_only" };
  }

  if (!inNightWindow) return { action: "skip", skipReason: "outside_night_window" };
  if (elapsedMs < DREAM_COOLDOWN_MS) return { action: "skip", skipReason: "cooldown_active" };
  return { action: "skip", skipReason: "insufficient_activity" };
}

/** Pure trigger-gate evaluator for Space Shared Pass (`scope = "user"`). */
export function evaluateSharedDreamGate(input: SharedDreamGateInput): DreamGateDecision {
  if (input.spacePausedOrDeleted) return { action: "skip", skipReason: "space_unavailable" };
  if (!input.hasEnabledBot) return { action: "skip", skipReason: "no_enabled_bot" };
  if (!input.hasModelAccess) return { action: "skip", skipReason: "no_model_access" };

  const backoffUntil = computeFailureBackoffUntil(input.recentRuns);
  if (backoffUntil && input.now.getTime() < backoffUntil.getTime()) {
    return { action: "skip", skipReason: "failure_backoff" };
  }

  const lastEffective = resolveLastEffectiveRunAt(input.recentRuns, input.lastEffectiveRunAt);
  const elapsedMs = lastEffective ? input.now.getTime() - lastEffective.getTime() : Infinity;
  const occupancyRatio = input.l1MaxBytes > 0 ? input.l1UsedBytes / input.l1MaxBytes : 0;
  const hasChange =
    input.hasModifiedSharedEntries || input.hasHotspotCandidate || input.pendingSignalCount > 0;

  if (
    occupancyRatio >= DREAM_EMERGENCY_OCCUPANCY_RATIO &&
    elapsedMs >= DREAM_EMERGENCY_COOLDOWN_MS &&
    hasChange
  ) {
    return { action: "run", triggerReason: "emergency_capacity" };
  }

  const inNightWindow = isInDreamNightWindow(input.now, input.timezone);
  if (inNightWindow && elapsedMs >= DREAM_COOLDOWN_MS && hasChange) {
    return { action: "run", triggerReason: "nightly" };
  }

  if (input.hasExpiredCandidate) {
    return { action: "expiry_only" };
  }

  if (!inNightWindow) return { action: "skip", skipReason: "outside_night_window" };
  if (elapsedMs < DREAM_COOLDOWN_MS) return { action: "skip", skipReason: "cooldown_active" };
  return { action: "skip", skipReason: "no_shared_changes" };
}
