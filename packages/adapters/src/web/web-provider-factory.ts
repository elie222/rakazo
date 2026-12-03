import type { WebProvider } from "@rakazo/adapter-kit";
import { FakeWebProvider } from "../providers/web/fake/fake-web.js";
import { KeenableWebProvider } from "../providers/web/keenable/keenable-web.js";
import { KeylessHttpWebProvider } from "../providers/web/keyless-http/keyless-http-web.js";
import { ParallelWebProvider } from "../providers/web/parallel/parallel-web.js";
import { webWithJsonSearch } from "./json-web-search.js";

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

/** Compose the explicitly selected backend, retaining the keyless HTTP default. */
export function createWebProvider(
  kind: string = resolveWebProviderKind(),
  options?: ConstructorParameters<typeof KeylessHttpWebProvider>[0],
): WebProvider {
  switch (kind) {
    case "parallel":
      return new ParallelWebProvider(options);
    case "keenable":
      return new KeenableWebProvider(options);
    case "brave":
      return webWithJsonSearch(
        { id: kind, keyless: false },
        new KeylessHttpWebProvider(options),
        async () => (await import("../providers/web/brave/brave-web.js")).braveSearch,
        options,
      );
    case "exa":
      return webWithJsonSearch(
        { id: kind, keyless: false },
        new KeylessHttpWebProvider(options),
        async () => (await import("../providers/web/exa/exa-web.js")).exaSearch,
        options,
      );
    case "octen":
      return webWithJsonSearch(
        { id: kind, keyless: false },
        new KeylessHttpWebProvider(options),
        async () => (await import("../providers/web/octen/octen-web.js")).octenSearch,
        options,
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
      return webWithJsonSearch(
        { id: kind, keyless: true },
        new KeylessHttpWebProvider(options),
        async () => (await import("../providers/web/searxng/searxng-web.js")).searxngSearch,
        options,
      );
    case "fake":
      return new FakeWebProvider();
    case "keyless-http":
    case "keyless":
    case "":
      return new KeylessHttpWebProvider(options);
    default:
      throw new Error(`Unknown web provider "${kind}"`);
  }
}
