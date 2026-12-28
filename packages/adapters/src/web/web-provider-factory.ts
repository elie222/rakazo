import type { WebProvider } from "@rakazo/adapter-kit";
import { FakeWebProvider } from "../providers/web/fake/fake-web.js";
import { KeenableWebProvider } from "../providers/web/keenable/keenable-web.js";
import { KeylessHttpWebProvider } from "../providers/web/keyless-http/keyless-http-web.js";
import { ParallelWebProvider } from "../providers/web/parallel/parallel-web.js";
import type { JsonWebSearch } from "./json-web-search.js";
import { webWithJsonSearch } from "./json-web-search.js";
import { webWithFetchFallback, webWithProviderFallbacks } from "./web-fetch-fallback.js";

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
  const direct = new KeylessHttpWebProvider(options);
  const primary = singleWebProvider(primaryKind, direct, options);
  if (!fallbackKinds.length) {
    return primary.directFallback
      ? webWithFetchFallback(primary.provider, direct)
      : primary.provider;
  }

  const fallbacks = fallbackKinds.map((name) => singleWebProvider(name, direct, options));
  if ([primary, ...fallbacks].filter(({ usesSharedSearchKey }) => usesSharedSearchKey).length > 1) {
    throw new Error("Choose only one of Brave, Exa, or Octen per WEB_SEARCH_API_KEY");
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
  const jsonSearch = (
    load: () => Promise<JsonWebSearch>,
    usesSharedSearchKey: boolean,
    searchCostUsd?: number,
  ): WebProviderSelection => ({
    provider: webWithJsonSearch(
      { id: kind, keyless: !usesSharedSearchKey, searchCostUsd },
      direct,
      load,
      options,
    ),
    reader: direct,
    usesSharedSearchKey,
  });
  switch (kind) {
    case "parallel":
      return ownReader(new ParallelWebProvider(options), true);
    case "keenable":
      return ownReader(new KeenableWebProvider(options), true);
    case "brave":
      return jsonSearch(
        async () => (await import("../providers/web/brave/brave-web.js")).braveSearch,
        true,
        // List price per search: $5 per 1,000 requests.
        0.005,
      );
    case "exa":
      return jsonSearch(
        async () => (await import("../providers/web/exa/exa-web.js")).exaSearch,
        true,
        // List price per search with highlights: $7 per 1,000 requests.
        0.007,
      );
    case "octen":
      return jsonSearch(
        async () => (await import("../providers/web/octen/octen-web.js")).octenSearch,
        true,
        // List price per search: $5 per 1,000 requests.
        0.005,
      );
    case "specstream":
      return webWithJsonSearch(
        { id: kind, keyless: false },
        new KeylessHttpWebProvider(options),
        async () =>
          (await import("../providers/web/specstream/specstream-web.js")).specstreamSearch,
        options,
      );
    case "searxng":
      return jsonSearch(
        async () => (await import("../providers/web/searxng/searxng-web.js")).searxngSearch,
        false,
      );
    case "fake":
      return ownReader(new FakeWebProvider());
    case "keyless-http":
      return ownReader(direct);
    default:
      throw new Error(`Unknown web provider "${kind}"`);
  }
}
