import type { ModelOAuthSignInMode } from "@rakazo/contracts";
import { MODEL_SIGN_IN_EXPIRED_ERROR } from "@rakazo/contracts";
import { pollUntil } from "../primitives/retry.js";
import { isRetryableError } from "../primitives/retry-policy.js";
import { DAY_MS } from "../primitives/time.js";

export type ModelOAuthCompletion =
  | { status: "pending" }
  | { status: "ready" }
  | { status: "error"; error: string };

type OAuthControllerRef = { current: AbortController | null };

export function cancelModelOAuthAttempt(ref: OAuthControllerRef, reset: () => void) {
  const controller = ref.current;
  controller?.abort();
  if (ref.current !== controller) return;
  ref.current = null;
  reset();
}

export function finishModelOAuthAttempt(
  ref: OAuthControllerRef,
  controller: AbortController,
  resetBusy: () => void,
) {
  if (ref.current !== controller) return;
  ref.current = null;
  resetBusy();
}

/** The server reports an expired code itself; past this margin the client stops asking. */
const EXPIRY_GRACE_MS = 60_000;
const AUTH_URL_POLL_INTERVAL_MS = 500;
const DEVICE_CODE_POLL_INTERVAL_MS = 5_000;

export async function waitForModelOAuthCompletion(
  complete: () => Promise<ModelOAuthCompletion>,
  options: {
    expiresInSeconds: number;
    mode?: ModelOAuthSignInMode;
    signal?: AbortSignal;
    pollIntervalMs?: number;
  },
): Promise<{ status: "ready" }> {
  const { signal } = options;
  return pollUntil(
    async () => {
      throwIfAborted(signal);
      let result: ModelOAuthCompletion;
      try {
        result = await complete();
      } catch (error) {
        throwIfAborted(signal);
        if (!isRetryableError(error)) throw error;
        // A failed status read does not mean the sign-in itself failed.
        return undefined;
      }
      throwIfAborted(signal);
      if (result.status === "error") throw new Error(result.error);
      return result.status === "ready" ? result : undefined;
    },
    {
      intervalMs:
        options.pollIntervalMs ??
        (options.mode === "auth-url" ? AUTH_URL_POLL_INTERVAL_MS : DEVICE_CODE_POLL_INTERVAL_MS),
      timeoutMs: options.expiresInSeconds * 1000 + EXPIRY_GRACE_MS,
      signal,
      onTimeout: () => {
        throw new Error(MODEL_SIGN_IN_EXPIRED_ERROR);
      },
    },
  );
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("OAuth polling cancelled");
}

/**
 * Whole days left until a subscription sign-in expires: 0 when less than 24 hours
 * remain (or it has passed), 1 when 24–48 hours remain, and N for N full days ahead.
 */
export function daysUntilSignInExpiry(expiresAt: string, now = Date.now()): number {
  const target = Date.parse(expiresAt);
  if (!Number.isFinite(target) || target <= now) return 0;
  return Math.floor((target - now) / DAY_MS);
}
