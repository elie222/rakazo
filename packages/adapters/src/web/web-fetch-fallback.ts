import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AdapterContext, WebFetchProvider, WebProvider } from "@rakazo/adapter-kit";
import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { isRetryableError, isTimeoutError, MAX_RETRY_AFTER_MS } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";
import { WebHttpError } from "./web-ssrf.js";

const DEFAULT_BUSY_MS = 30_000;

export function webProviderBusy(
  status: number | undefined,
  options?: { cause?: unknown; retryAfterMs?: number },
): WebProviderBusyError | undefined {
  if (status === undefined || status < 400 || status >= 600 || !isRetryableError({ status }))
    return;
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
    fetch: withFallback("fetch", [primary, direct], (provider) => provider.fetch.bind(provider), {
      now,
      originReader: direct,
    }),
  };
}

export function webWithProviderFallbacks(
  providers: readonly [WebProvider, ...WebProvider[]],
  readers: readonly [WebFetchProvider, ...WebFetchProvider[]],
  direct: WebFetchProvider,
  now: () => number = Date.now,
): WebProvider {
  const providerCooldowns = new Map<object, number>();
  const free = providers.filter((provider) => !provider.describe().capabilities.searchCostUsd);
  const search = withFallback("search", providers, (provider) => provider.search.bind(provider), {
    now,
    providerCooldowns,
  });
  return {
    describe: () => {
      const description = providers[0].describe();
      // Any of them may answer a search, so one is held at the dearest.
      const searchCostUsd = Math.max(
        0,
        ...providers.map((provider) => provider.describe().capabilities.searchCostUsd ?? 0),
      );
      return {
        ...description,
        capabilities: { ...description.capabilities, ...(searchCostUsd ? { searchCostUsd } : {}) },
      };
    },
    search,
    searchFree: free.length ? (request, context) => search(request, context, free) : undefined,
    fetch: withFallback("fetch", readers, (provider) => provider.fetch.bind(provider), {
      now,
      providerCooldowns,
      originReader: direct,
    }),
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
  {
    now,
    providerCooldowns,
    originReader,
  }: {
    now: () => number;
    providerCooldowns?: Map<object, number>;
    originReader?: Provider;
  },
) {
  const attempts = providers.map((provider) => ({
    provider,
    id: provider.describe().id,
    run: bind(provider),
    originReader: provider === originReader,
    busyUntil: 0,
  }));
  const availableAt = (attempt: (typeof attempts)[number]) =>
    Math.max(
      attempt.busyUntil,
      attempt.originReader ? 0 : (providerCooldowns?.get(attempt.provider) ?? 0),
    );
  return async (
    request: Request,
    context: AdapterContext,
    allowed?: readonly Provider[],
  ): Promise<Result> => {
    const eligible = allowed
      ? attempts.filter(({ provider }) => allowed.includes(provider))
      : attempts;
    let lastError: unknown;
    for (const attempt of eligible) {
      context.signal.throwIfAborted();
      request.signal?.throwIfAborted();
      if (now() < availableAt(attempt)) continue;
      try {
        const result = await attempt.run(request, context);
        context.signal.throwIfAborted();
        request.signal?.throwIfAborted();
        return result;
      } catch (error) {
        context.signal.throwIfAborted();
        request.signal?.throwIfAborted();
        const busy =
          error instanceof WebProviderBusyError
            ? error
            : providerCooldowns && error instanceof WebHttpError
              ? webProviderBusy(error.status, { cause: error, retryAfterMs: error.retryAfterMs })
              : undefined;
        if (!busy && !(providerCooldowns && isTimeoutError(error))) throw error;
        lastError = busy ?? error;
        // A slow or busy page origin does not make the direct reader unavailable for other URLs.
        if (!attempt.originReader) {
          const waitMs = Math.min(busy?.retryAfterMs ?? DEFAULT_BUSY_MS, MAX_RETRY_AFTER_MS);
          const busyUntil = Math.max(availableAt(attempt), now() + waitMs);
          // A service response applies to both operations. A timeout can be specific to one.
          if (providerCooldowns && error instanceof WebProviderBusyError) {
            providerCooldowns.set(attempt.provider, busyUntil);
          } else {
            attempt.busyUntil = busyUntil;
          }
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
    if (lastError !== undefined) throw lastError;
    throw new WebProviderBusyError("All configured web providers are temporarily unavailable.", {
      retryAfterMs: Math.max(0, Math.min(...eligible.map(availableAt)) - now()),
    });
  };
}
