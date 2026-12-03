import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { WebFetchProvider, WebProvider } from "@rakazo/adapter-kit";
import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";

const DEFAULT_BUSY_MS = 30_000;
const MAX_BUSY_MS = 5 * 60_000;

/** Rethrows a remote web service's HTTP answer that says to try later as the typed busy error. */
export function rethrowWebProviderBusy(error: unknown): never {
  if (!(error instanceof StreamableHTTPError) || (error.code !== 429 && error.code !== 503))
    throw error;
  throw new WebProviderBusyError(
    error.code === 429
      ? "The web service is rate limited. Try again later."
      : "The web service is unavailable. Try again later.",
    { cause: error },
  );
}

/**
 * Pages the provider is too busy to read are read directly instead, with the same SSRF checks
 * and size limits. While the provider has asked to wait, reads skip it.
 */
export function webWithFetchFallback(
  primary: WebProvider,
  direct: WebFetchProvider,
  now: () => number = Date.now,
): WebProvider {
  let busyUntil = 0;
  return {
    describe: () => primary.describe(),
    search: primary.search.bind(primary),
    async fetch(request, context) {
      if (now() < busyUntil) return direct.fetch(request, context);
      try {
        return await primary.fetch(request, context);
      } catch (error) {
        if (!(error instanceof WebProviderBusyError)) throw error;
        const waitMs = Math.min(error.retryAfterMs ?? DEFAULT_BUSY_MS, MAX_BUSY_MS);
        busyUntil = Math.max(busyUntil, now() + waitMs);
        getLogger().warn("web.fetch.provider_busy", {
          "web.provider": primary.describe().id,
          "error.code": error.code,
          "web.retry_after_ms": error.retryAfterMs,
        });
        return direct.fetch(request, context);
      }
    },
  };
}
