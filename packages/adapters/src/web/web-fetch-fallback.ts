import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AdapterContext, WebFetchProvider, WebProvider } from "@rakazo/adapter-kit";
import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { MAX_RETRY_AFTER_MS } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { WebHttpError } from "./web-ssrf.js";

const DEFAULT_BUSY_MS = 30_000;

export function webProviderBusy(
  status: number | undefined,
  options?: { cause?: unknown; retryAfterMs?: number },
): WebProviderBusyError | undefined {
  if (status === undefined || (status !== 429 && (status < 500 || status >= 600))) return;
  return new WebProviderBusyError(
    status === 429
      ? "The web service is rate limited. Try again later."
      : "The web service is unavailable. Try again later.",
    options,
  );
}

/** Rethrows a remote web service's HTTP answer that says to try later as the typed busy error. */
export function rethrowWebProviderBusy(error: unknown): never {
  if (!(error instanceof StreamableHTTPError)) throw error;
  throw webProviderBusy(error.code, { cause: error }) ?? error;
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
  return {
    describe: () => primary.describe(),
    search: primary.search.bind(primary),
    fetch: withFallback(
      "fetch",
      [primary, direct],
      (provider) => provider.fetch.bind(provider),
      now,
    ),
  };
}

export function webWithProviderFallbacks(
  providers: readonly [WebProvider, ...WebProvider[]],
  readers: readonly [WebFetchProvider, ...WebFetchProvider[]],
  now: () => number = Date.now,
): WebProvider {
  return {
    describe: () => providers[0].describe(),
    search: withFallback(
      "search",
      providers,
      (provider) => provider.search.bind(provider),
      now,
      true,
    ),
    fetch: withFallback("fetch", readers, (provider) => provider.fetch.bind(provider), now, true),
  };
}

function withFallback<
  Provider extends { describe(): { id: string } },
  Request extends { signal?: AbortSignal },
  Result,
>(
  operation: "search" | "fetch",
  providers: readonly [Provider, ...Provider[]],
  bind: (provider: Provider) => (request: Request, context: AdapterContext) => Promise<Result>,
  now: () => number,
  handleTransientFailures = false,
) {
  const attempts = providers.slice(0, -1).map((provider) => ({
    id: provider.describe().id,
    run: bind(provider),
    busyUntil: 0,
  }));
  const last = bind(providers.at(-1)!);
  return async (request: Request, context: AdapterContext): Promise<Result> => {
    for (const attempt of attempts) {
      context.signal.throwIfAborted();
      request.signal?.throwIfAborted();
      if (now() < attempt.busyUntil) continue;
      try {
        return await attempt.run(request, context);
      } catch (error) {
        context.signal.throwIfAborted();
        request.signal?.throwIfAborted();
        const busy =
          error instanceof WebProviderBusyError
            ? error
            : handleTransientFailures && error instanceof WebHttpError
              ? webProviderBusy(error.status, { retryAfterMs: error.retryAfterMs })
              : undefined;
        if (
          !busy &&
          !(handleTransientFailures && error instanceof Error && error.name === "TimeoutError")
        )
          throw error;
        // A busy page origin does not make the direct reader unavailable for other URLs.
        if (busy && (operation === "search" || !(error instanceof WebHttpError))) {
          const waitMs = Math.min(busy.retryAfterMs ?? DEFAULT_BUSY_MS, MAX_RETRY_AFTER_MS);
          attempt.busyUntil = Math.max(attempt.busyUntil, now() + waitMs);
        }
        getLogger().warn(
          busy ? `web.${operation}.provider_busy` : `web.${operation}.provider_timeout`,
          {
            "web.provider": attempt.id,
            "error.code": busy?.code ?? "TIMEOUT",
            "web.retry_after_ms": busy?.retryAfterMs,
          },
        );
      }
    }
    context.signal.throwIfAborted();
    request.signal?.throwIfAborted();
    return last(request, context);
  };
}
