import type { WebProvider } from "@rakazo/adapter-kit";
import {
  cancelResponseBody,
  deadlineSignal,
  parseRetryAfter,
  readResponseWithin,
  sliceWellFormed,
} from "@rakazo/core";
import { z } from "zod";
import { combineSignals } from "../integrations/connector-safety.js";
import { webProviderBusy } from "./web-fetch-fallback.js";
import { clampMaxResults } from "./web-limits.js";
import { isBlockedHostname, WebHttpError } from "./web-ssrf.js";

export type JsonWebSearchHit = {
  url: string;
  title?: string | null;
  snippet?: string | null;
  published?: unknown;
};

export type JsonWebSearch = (
  query: string,
  maxResults: number,
  request: (url: string | URL, init?: RequestInit) => Promise<unknown>,
) => Promise<JsonWebSearchHit[]>;

export const searchResultSource = z.object({
  url: z.string().max(8192),
  title: z.string().nullish(),
});

/** The day a provider's publication date starts with, if it is a real `YYYY-MM-DD` date. */
export function publishedDay(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return z.iso.date().safeParse(value.slice(0, 10)).data;
}

/** JSON search uses a fixed service URL. Only the deployment operator can set a custom URL. */
export function webWithJsonSearch(
  /** `searchCostUsd`: what one search costs the deployment, absent when it is free. */
  descriptor: { id: string; keyless: boolean; searchCostUsd?: number },
  local: WebProvider,
  load: () => Promise<JsonWebSearch>,
  options?: { fetch?: typeof fetch; searchTimeoutMs?: number },
): WebProvider {
  let backend: Promise<JsonWebSearch> | undefined;
  return {
    describe: () => {
      const description = local.describe();
      return {
        ...description,
        id: descriptor.id,
        capabilities: {
          ...description.capabilities,
          keyless: descriptor.keyless,
          ...(descriptor.searchCostUsd ? { searchCostUsd: descriptor.searchCostUsd } : {}),
        },
      };
    },
    fetch: local.fetch.bind(local),
    async search(request, context) {
      const query = request.query.trim();
      if (!query) throw new Error("query is required");
      const maxResults = clampMaxResults(request.maxResults);
      const signal = deadlineSignal(
        options?.searchTimeoutMs ?? 15_000,
        combineSignals(request.signal, context.signal),
      );
      signal.throwIfAborted();
      if (!backend) {
        const pending = load().catch((error: unknown) => {
          if (backend === pending) backend = undefined;
          throw error;
        });
        backend = pending;
      }
      const search = await backend;
      const hits = await search(query, maxResults, async (url, init) => {
        let response: Response;
        try {
          response = await (options?.fetch ?? fetch)(url, {
            ...init,
            signal,
            redirect: "error",
          });
        } catch (error) {
          signal.throwIfAborted();
          throw error;
        }
        if (!response.ok) {
          cancelResponseBody(response);
          throw new WebHttpError(
            response.status,
            parseRetryAfter(response.headers.get("retry-after")),
          );
        }
        const bytes = await readResponseWithin(response, {
          maxBytes: 1024 * 1024,
          tooLargeMessage: "Web search response is too large",
          signal,
        });
        try {
          return JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          throw new SyntaxError("Invalid web search response");
        }
      }).catch((error: unknown) => {
        if (!(error instanceof WebHttpError)) throw error;
        throw (
          webProviderBusy(error.status, { retryAfterMs: error.retryAfterMs }) ??
          new Error(`Web search returned HTTP ${error.status}`)
        );
      });
      if (descriptor.searchCostUsd) request.reportCostUsd?.(descriptor.searchCostUsd);
      return hits
        .flatMap((hit) => {
          const url = URL.parse(hit.url);
          if (
            !url ||
            (url.protocol !== "http:" && url.protocol !== "https:") ||
            url.username ||
            url.password ||
            isBlockedHostname(url.hostname)
          )
            return [];
          const published = publishedDay(hit.published);
          return [
            {
              url: url.href,
              title: sliceWellFormed(hit.title?.trim() || url.href, 1000),
              snippet: sliceWellFormed(hit.snippet ?? "", 8000),
              ...(published && { published }),
            },
          ];
        })
        .slice(0, maxResults);
    },
  };
}
