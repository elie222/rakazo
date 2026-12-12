import type { ModelCatalogEntry, ModelCredential } from "@rakazo/contracts";
import { modelConnectionNames, providerDisplayName } from "@rakazo/contracts/model-backups";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts/model-connections";
import { canonicalPiProviderId } from "@rakazo/contracts/model-provider";
import {
  compatibleEndpointPresets,
  savedCompatibleEndpointMatches,
} from "@rakazo/contracts/openai-compatible-ui";
import { popularModelProvidersFirst } from "@rakazo/core/model-providers";

/** A provider a connection can be made to: a catalog provider, or a hosted compatible service. */
export type Connectable = { key: string; provider: string; name: string; baseUrl?: string };

const PRESET = ".";

/**
 * Every provider the catalog offers, popular first, plus the hosted presets of the compatible one.
 * `key` names each in a route: the provider id, or the compatible id and the preset's place.
 */
export function connectableProviders(catalog: readonly ModelCatalogEntry[]): Connectable[] {
  const grouped = new Map<string, Connectable>();
  for (const entry of catalog) {
    if (entry.auth === "cli" || (entry.cliRuntime && !entry.signIn) || grouped.has(entry.provider))
      continue;
    grouped.set(entry.provider, {
      key: modelRef(entry.provider),
      provider: entry.provider,
      name: providerDisplayName(entry),
    });
  }
  const all = [...grouped.values()];
  compatibleEndpointPresets(catalog).forEach((preset, index) => {
    all.push({
      key: `${OPENAI_COMPATIBLE_PROVIDER_ID}${PRESET}${index}`,
      provider: OPENAI_COMPATIBLE_PROVIDER_ID,
      name: preset.name,
      baseUrl: preset.baseUrl,
    });
  });
  return popularModelProvidersFirst(
    all,
    (provider) => provider.provider,
    (provider) => provider.name,
  );
}

/** The providers with no connection yet, and the hosted services not saved yet. */
export function unconnectedProviders(
  providers: readonly Connectable[],
  credentials: readonly ModelCredential[],
): Connectable[] {
  return providers.filter((provider) =>
    credentials.every((entry) =>
      provider.baseUrl
        ? entry.provider !== OPENAI_COMPATIBLE_PROVIDER_ID ||
          !savedCompatibleEndpointMatches(entry.baseUrl ?? "", provider.baseUrl)
        : canonicalPiProviderId(entry.provider) !== canonicalPiProviderId(provider.provider),
    ),
  );
}

export function connectableByKey(
  catalog: readonly ModelCatalogEntry[],
  key: string,
): Connectable | undefined {
  return connectableProviders(catalog).find((provider) => provider.key === key);
}

/** A connection's name as every client shows it, from its provider's catalog entry. */
export function connectionNames(
  catalog: readonly ModelCatalogEntry[],
  credential: ModelCredential,
): { providerName: string; connectionName: string } {
  const entry = catalog.find(
    (candidate) =>
      canonicalPiProviderId(candidate.provider) === canonicalPiProviderId(credential.provider),
  );
  return modelConnectionNames(entry ?? { provider: credential.provider }, credential);
}

/** A model id as one route segment: ids may hold slashes, so each is escaped with `~`. */
export function modelRef(modelId: string): string {
  return encodeURIComponent(modelId).replace(/~/g, "%7E").replace(/%/g, "~");
}

export function modelFromRef(ref: string): string {
  try {
    return decodeURIComponent(ref.replace(/~/g, "%"));
  } catch {
    return "";
  }
}
