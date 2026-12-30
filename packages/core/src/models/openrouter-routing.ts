export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export type OpenRouterDataCollection = "allow" | "deny";

export type OpenRouterProviderRouting = {
  zdr?: boolean;
  allow_fallbacks?: boolean;
  data_collection?: OpenRouterDataCollection;
};

/**
 * Normalize an OpenRouter API base URL (e.g. default or regional `https://eu.openrouter.com/api/v1`).
 * Rejects non-HTTPS or malformed URLs by returning `null`.
 */
export function normalizeOpenRouterBaseUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_OPENROUTER_BASE_URL;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Build OpenRouter's optional `provider` routing preferences object.
 * Returns `undefined` when no overrides are set so default requests remain unchanged.
 */
export function buildOpenRouterProviderRouting(input: {
  zdr?: boolean;
  allowFallbacks?: boolean;
  dataCollection?: OpenRouterDataCollection;
}): OpenRouterProviderRouting | undefined {
  const routing: OpenRouterProviderRouting = {};
  if (input.zdr !== undefined) routing.zdr = input.zdr;
  if (input.allowFallbacks !== undefined) routing.allow_fallbacks = input.allowFallbacks;
  if (input.dataCollection !== undefined) routing.data_collection = input.dataCollection;
  return Object.keys(routing).length > 0 ? routing : undefined;
}
