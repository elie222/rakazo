import { parseRetryAfter } from "@rakazo/core";

/** HTTP 400/401/403/404/422 cannot succeed on retry; 429 and 5xx remain retryable. */
export function isPermanentHttpSendError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 422;
}

/**
 * Seconds to wait before retrying: the error's own `retryAfter` (Chat SDK and Slack errors), else
 * the `Retry-After` header a Stainless SDK APIError carries on 429/503 responses.
 */
export function retryAfterSeconds(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const { retryAfter, headers } = error as { retryAfter?: unknown; headers?: unknown };
  if (typeof retryAfter === "number" && Number.isFinite(retryAfter)) return retryAfter;
  const headerValue =
    headers instanceof Headers
      ? headers.get("retry-after")
      : headers && typeof headers === "object"
        ? headerField(headers as Record<string, unknown>)
        : undefined;
  const ms = parseRetryAfter(headerValue);
  return ms !== undefined && ms > 0 ? Math.ceil(ms / 1000) : undefined;
}

function headerField(headers: Record<string, unknown>): string | undefined {
  const value = headers["retry-after"] ?? headers["Retry-After"];
  return typeof value === "string" ? value : undefined;
}
