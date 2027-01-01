import type { WebProvider } from "@rakazo/adapter-kit";
import { FakeWebProvider } from "../providers/web/fake/fake-web.js";
import { KeenableWebProvider } from "../providers/web/keenable/keenable-web.js";
import { KeylessHttpWebProvider } from "../providers/web/keyless-http/keyless-http-web.js";
import { ParallelWebProvider } from "../providers/web/parallel/parallel-web.js";
import type { JsonWebSearch } from "./json-web-search.js";
import { webWithJsonSearch } from "./json-web-search.js";
import { webWithFetchFallback, webWithProviderFallbacks } from "./web-fetch-fallback.js";
import { createPublicOnlyFetch } from "./web-ssrf.js";

type WebProviderOptions = ConstructorParameters<typeof KeylessHttpWebProvider>[0];

type WebProviderSelection = {
  provider: WebProvider;
  reader: WebProvider;
  directFallback?: boolean;
  usesSharedSearchKey?: boolean;
};

/**
 * Pi 0.84 exposes no provider-neutral native-search API, so the default is keyless HTTP and core
 * runs with no hosted search vendor.
 */
export function resolveWebProviderKind(source: NodeJS.ProcessEnv = process.env): string {
  const raw = source.WEB_PROVIDER?.trim().toLowerCase();
  if (!raw || raw === "keyless" || raw === "keyless-http") return "keyless-http";
  if (raw === "fake") return "fake";
  return raw;
}

/** Compose the selected providers in order, retaining the single-provider defaults. */
export function createWebProvider(
  kind: string = resolveWebProviderKind(),
  options?: WebProviderOptions,
): WebProvider {
  const kinds = new Set(
    kind
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean)
      .map((name) => (name === "keyless" ? "keyless-http" : name)),
  );
  const [primaryKind = "keyless-http", ...fallbackKinds] = kinds;
  if (kinds.has("json") && kinds.has("searxng")) {
    throw new Error("Choose only one of JSON or SearXNG per WEB_SEARCH_URL");
  }
  const direct = new KeylessHttpWebProvider(options);
  const primary = singleWebProvider(primaryKind, direct, options);
  if (!fallbackKinds.length) {
    return primary.directFallback
      ? webWithFetchFallback(primary.provider, direct)
      : primary.provider;
  }

  const fallbacks = fallbackKinds.map((name) => singleWebProvider(name, direct, options));
  if ([primary, ...fallbacks].filter(({ usesSharedSearchKey }) => usesSharedSearchKey).length > 1) {
    throw new Error("Choose only one of Brave, Exa, Octen, or JSON per WEB_SEARCH_API_KEY");
  }
  const otherReaders = new Set([...fallbacks.map(({ reader }) => reader), direct]);
  otherReaders.delete(primary.reader);
  return webWithProviderFallbacks(
    [primary.provider, ...fallbacks.map(({ provider }) => provider)],
    [primary.reader, ...otherReaders],
    direct,
  );
}

function singleWebProvider(
  kind: string,
  direct: WebProvider,
  options: WebProviderOptions,
): WebProviderSelection {
  const ownReader = (provider: WebProvider, directFallback = false): WebProviderSelection => ({
    provider,
    reader: provider,
    directFallback,
  });
  // Load only the JSON search backends selected in the runtime provider list.
  const jsonSearch = (
    load: () => Promise<JsonWebSearch>,
    credential: "shared-key" | "dedicated-key" | "none",
    searchCostUsd?: number,
    fetch = options?.fetch,
  ): WebProviderSelection => ({
    provider: webWithJsonSearch(
      { id: kind, keyless: credential === "none", searchCostUsd },
      direct,
      load,
      { ...options, fetch },
    ),
    reader: direct,
    usesSharedSearchKey: credential === "shared-key",
  });
  switch (kind) {
    case "parallel":
      return ownReader(new ParallelWebProvider(options), true);
    case "keenable":
      return ownReader(new KeenableWebProvider(options), true);
    case "brave":
      return jsonSearch(
        async () => (await import("../providers/web/brave/brave-web.js")).braveSearch,
        "shared-key",
        // List price per search: $5 per 1,000 requests.
        0.005,
      );
    case "exa":
      return jsonSearch(
        async () => (await import("../providers/web/exa/exa-web.js")).exaSearch,
        "shared-key",
        // List price per search with highlights: $7 per 1,000 requests.
        0.007,
      );
    case "octen":
      return jsonSearch(
        async () => (await import("../providers/web/octen/octen-web.js")).octenSearch,
        "shared-key",
        // List price per search: $5 per 1,000 requests.
        0.005,
      );
    case "json": {
      const raw = process.env.WEB_SEARCH_COST_USD?.trim() ?? "";
      const cost = Number(raw);
      if (!/^\d+(?:\.\d{1,6})?$/.test(raw) || cost > Number.MAX_SAFE_INTEGER / 1_000_000) {
        throw new Error(
          "Set WEB_SEARCH_COST_USD to the cost per JSON search with up to six decimal places, or 0 if free",
        );
      }
      return jsonSearch(
        async () => (await import("../providers/web/json/json-web.js")).jsonSearch,
        "shared-key",
        cost,
        createPublicOnlyFetch(options?.resolveHostname, options?.fetch),
      );
    }
    case "searxng":
      return jsonSearch(
        async () => (await import("../providers/web/searxng/searxng-web.js")).searxngSearch,
        "none",
      );
    case "serpapi":
      return jsonSearch(
        async () => (await import("../providers/web/serpapi/serpapi-web.js")).serpApiSearch,
        "dedicated-key",
      );
    case "fake":
      return ownReader(new FakeWebProvider());
    case "keyless-http":
      return ownReader(direct);
    default:
      throw new Error(`Unknown web provider "${kind}"`);
  }
}
