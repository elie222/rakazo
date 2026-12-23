import type { OAuthCredential } from "@earendil-works/pi-ai";
import type { PlanLimitWindow } from "@rakazo/contracts";
import { readBoundedJsonResponse } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { oauthCredentialAccountId } from "../runtime/pi/models/model-auth-resolution.js";

const MAX_BYTES = 64 * 1024;
const TIMEOUT_MS = 10_000;

export interface PlanLimitsProvider {
  /** The subscription's own name, which is what people know their plan by. */
  name: string;
  read: (
    credential: OAuthCredential,
    fetchImpl: typeof fetch,
    now?: number,
  ) => Promise<PlanLimitWindow[]>;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("schema");
  return value as Record<string, unknown>;
}

function percent(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error("schema");
  return Math.min(100, value);
}

/** Seconds since the epoch or an ISO string; anything else is unknown. */
function resetTime(value: unknown): string | null {
  const ms =
    typeof value === "number"
      ? Number.isFinite(value)
        ? value * 1000
        : NaN
      : typeof value === "string"
        ? Date.parse(value)
        : NaN;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function resetTimeWithFallback(
  resetAt: unknown,
  resetAfterSeconds: unknown,
  now: number,
): string | null {
  const absolute = resetTime(resetAt);
  if (absolute) return absolute;
  if (
    typeof resetAfterSeconds === "number" &&
    Number.isFinite(resetAfterSeconds) &&
    resetAfterSeconds > 0
  ) {
    const date = new Date(now + resetAfterSeconds * 1000);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }
  return null;
}

function periodFor(seconds: unknown): PlanLimitWindow["period"] | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds <= 86_400) return "session";
  if (seconds <= 8 * 86_400) return "week";
  return "month";
}

async function getJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
): Promise<unknown> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetchImpl(url, {
    headers: { ...headers, accept: "application/json" },
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    await bestEffort("cancel unread response body", response.body?.cancel());
    throw new Error(`http ${response.status}`);
  }
  return readBoundedJsonResponse(response, MAX_BYTES, signal);
}

/** Session and weekly windows; per-model weekly limits do not gate the shared allowance. */
export function parseClaudePlanLimits(payload: unknown): PlanLimitWindow[] {
  const body = record(payload);
  const windows: PlanLimitWindow[] = [];
  for (const [key, period] of [
    ["five_hour", "session"],
    ["seven_day", "week"],
  ] as const) {
    if (body[key] == null) continue;
    const window = record(body[key]);
    windows.push({
      period,
      usedPercent: percent(window.utilization),
      resetsAt: resetTime(window.resets_at),
    });
  }
  return windows;
}

/** The account's primary and secondary windows, named by their length. */
export function parseChatGptPlanLimits(payload: unknown, now = Date.now()): PlanLimitWindow[] {
  const limits = record(record(payload).rate_limit);
  const byPeriod = new Map<PlanLimitWindow["period"], PlanLimitWindow>();
  for (const key of ["primary_window", "secondary_window"]) {
    if (limits[key] == null) continue;
    const window = record(limits[key]);
    const period = periodFor(window.limit_window_seconds);
    if (!period) continue;
    const parsed: PlanLimitWindow = {
      period,
      usedPercent: percent(window.used_percent),
      resetsAt: resetTimeWithFallback(window.reset_at, window.reset_after_seconds, now),
    };
    const existing = byPeriod.get(period);
    if (!existing || parsed.usedPercent > existing.usedPercent) {
      byPeriod.set(period, parsed);
    }
  }
  return [...byPeriod.values()];
}

export const claudePlanLimitsProvider: PlanLimitsProvider = {
  name: "Claude",
  read: async (credential, fetchImpl) =>
    parseClaudePlanLimits(
      await getJson(fetchImpl, "https://api.anthropic.com/api/oauth/usage", {
        authorization: `Bearer ${credential.access}`,
        "anthropic-beta": "oauth-2025-04-20",
      }),
    ),
};

export const chatGptPlanLimitsProvider: PlanLimitsProvider = {
  name: "ChatGPT",
  read: async (credential, fetchImpl, now = Date.now()) => {
    const accountId = oauthCredentialAccountId(credential);
    if (!accountId) throw new Error("account");
    return parseChatGptPlanLimits(
      await getJson(fetchImpl, "https://chatgpt.com/backend-api/wham/usage", {
        authorization: `Bearer ${credential.access}`,
        "chatgpt-account-id": accountId,
        originator: "rakazo",
      }),
      now,
    );
  },
};
