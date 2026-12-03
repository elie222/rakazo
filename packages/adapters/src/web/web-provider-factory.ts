import type { WebProvider } from "@rakazo/adapter-kit";
import { FakeWebProvider } from "../providers/web/fake/fake-web.js";
import { KeenableWebProvider } from "../providers/web/keenable/keenable-web.js";
import { KeylessHttpWebProvider } from "../providers/web/keyless-http/keyless-http-web.js";
import { ParallelWebProvider } from "../providers/web/parallel/parallel-web.js";
import { webWithJsonSearch } from "./json-web-search.js";
import { webWithFetchFallback, webWithProviderFallbacks } from "./web-fetch-fallback.js";

type WebProviderOptions = ConstructorParameters<typeof KeylessHttpWebProvider>[0];
const sharedSearchKeyProviders = new Set(["brave", "exa", "octen"]);
const remoteReaders = new Set(["parallel", "keenable"]);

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
  if ([...kinds].filter((name) => sharedSearchKeyProviders.has(name)).length > 1) {
    throw new Error("Choose only one of Brave, Exa, or Octen per WEB_SEARCH_API_KEY");
  }
  const [primaryKind = "keyless-http", ...fallbackKinds] = kinds;
  const direct = new KeylessHttpWebProvider(options);
  const primary = singleWebProvider(primaryKind, direct, options);
  if (!fallbackKinds.length) {
    return remoteReaders.has(primaryKind) ? webWithFetchFallback(primary, direct) : primary;
  }

  const fallbacks = fallbackKinds.map((name) => singleWebProvider(name, direct, options));
  const reader = (provider: WebProvider) => {
    const { id } = provider.describe();
    return sharedSearchKeyProviders.has(id) || id === "searxng" ? direct : provider;
  };
  const firstReader = reader(primary);
  const otherReaders = new Set([...fallbacks.map(reader), direct]);
  otherReaders.delete(firstReader);
  return webWithProviderFallbacks([primary, ...fallbacks], [firstReader, ...otherReaders]);
}

function singleWebProvider(
  kind: string,
  direct: WebProvider,
  options: WebProviderOptions,
): WebProvider {
  switch (kind) {
    case "parallel":
      return new ParallelWebProvider(options);
    case "keenable":
      return new KeenableWebProvider(options);
    case "brave":
      return webWithJsonSearch(
        { id: kind, keyless: false },
        direct,
        async () => (await import("../providers/web/brave/brave-web.js")).braveSearch,
        options,
      );
    case "exa":
      return webWithJsonSearch(
        { id: kind, keyless: false },
        direct,
        async () => (await import("../providers/web/exa/exa-web.js")).exaSearch,
        options,
      );
    case "octen":
      return webWithJsonSearch(
        { id: kind, keyless: false },
        direct,
        async () => (await import("../providers/web/octen/octen-web.js")).octenSearch,
        options,
      );
    case "searxng":
      return webWithJsonSearch(
        { id: kind, keyless: true },
        direct,
        async () => (await import("../providers/web/searxng/searxng-web.js")).searxngSearch,
        options,
      );
    case "fake":
      return new FakeWebProvider();
    case "keyless-http":
      return direct;
    default:
      throw new Error(`Unknown web provider "${kind}"`);
  }
}
