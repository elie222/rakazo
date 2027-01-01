import type { Api, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type {
  CompatibleEndpointPreset,
  ModelCatalogEntry,
  ModelOAuthSignInMode,
  ModelRoutingField,
  ThinkingLevel,
} from "@rakazo/contracts";
import {
  assertHeaderSafeApiKey,
  ConnectionSetupError,
  canonicalPiProviderId,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  trimEndChars,
} from "@rakazo/contracts";
import { cancelResponseBody, deadlineSignal } from "@rakazo/core";
import {
  approvedModelCreditOffering,
  modelCreditOfferings,
} from "../../../model-credits/offerings.js";
import { cloudflareRoutingFields } from "../../../models/endpoints/cloudflare-ai-gateway.js";
import {
  COMPATIBLE_ENDPOINT_PRESETS,
  compatibleEndpointPresetsFor,
} from "../../../models/endpoints/openai-compatible-url.js";
import {
  modelProviderAllowed,
  modelProviderAllowlist,
} from "../../../models/model-provider-allowlist.js";
import { modelProviderDefinition } from "../../../models/model-provider-registry.js";
import { CLAUDE_CODE_PROVIDER_ID } from "../../../providers/cli-model/claude-code/provider-id.js";
import { MODEL_CONNECT_TIMEOUT_MS } from "../pi-runtime-limits.js";
import { maximumModelCallCost } from "../usage/pi-usage.js";
import { piBuiltinModels } from "./pi-builtin-models.js";
import { isChatModelId } from "./pi-live-model.js";
import { LOCAL_PROVIDER_ID, registerLocalProvider } from "./pi-local-provider.js";
import { applyPiModelCompatibility } from "./pi-model-compat.js";
import { loadProviderOAuth } from "./pi-oauth.js";
import {
  OPENAI_COMPATIBLE_PROVIDER_ID,
  probeOpenAiCompatibleModels,
  registerOpenAiCompatibleCatalog,
} from "./pi-openai-compatible-provider.js";

export type PiCatalogAuth = "api-key" | "oauth" | "both";

export type PiCatalogEntry = {
  recommended?: boolean;
  provider: string;
  providerName: string;
  subscriptionName?: string;
  subscriptionNameId?: string;
  id: string;
  label: string;
  billing: string;
  auth: PiCatalogAuth;
  oauthLabel?: string;
  authHint?: string;
  keyPlaceholder?: string;
  subscription: boolean;
  signIn?: ModelOAuthSignInMode;
  signInSetup?: ModelCatalogEntry["signInSetup"];
  reasoning?: boolean;
  thinkingLevels?: ThinkingLevel[];
  defaultCapabilities?: { images?: boolean; reasoning?: boolean; thinkingLevels?: ThinkingLevel[] };
  /** The model reads images. Left out where a connection setting decides it. */
  images?: boolean;
  /** The model card's context window and output ceiling. */
  contextWindow?: number;
  maxTokens?: number;
  placeholder?: boolean;
  /** Provider models share one pinned HTTPS models-list base URL. */
  catalogProbe?: boolean;
  routingFields?: ModelRoutingField[];
  dataRetentionControl?: true;
  endpointPresets?: CompatibleEndpointPreset[];
  live?: true;
};

export function isRecommendedCatalogModel(provider: string, id: string): boolean {
  return modelProviderDefinition(canonicalPiProviderId(provider))?.recommendedModel === id;
}

/**
 * Whether an agent run can use this model. Pickers leave the rest out so a new user cannot
 * choose a model whose every run fails; saved choices keep working and stay visible.
 */
export function catalogModelServesAgents(
  model: Pick<Model<Api>, "provider" | "id"> & {
    cost?: Pick<Model<Api>["cost"], "input" | "output">;
  },
): boolean {
  const provider = canonicalPiProviderId(model.provider);
  // Batch, voice/audio, image/video, and safety-guard models cannot serve agent chat runs.
  if (!isChatModelId(model.id)) return false;
  // OpenCode's free tier only answers its own app; the registry prices those models at zero.
  if (provider === "opencode" && model.cost?.input === 0 && model.cost.output === 0) return false;
  return !modelProviderDefinition(provider)?.unservedModels?.includes(model.id);
}

/** Drop models agents cannot run, keeping any `provider:id` the account has already saved. */
export function offeredCatalog<T extends { provider: string; id: string }>(
  entries: readonly T[],
  saved: ReadonlySet<string> = new Set(),
): T[] {
  return entries.filter(
    (entry) => !hiddenCatalogModel(entry) || saved.has(`${entry.provider}:${entry.id}`),
  );
}

/** A bundled model priced in the registry, or a live id judged by its id alone. */
export function hiddenCatalogModel(entry: { provider: string; id: string }): boolean {
  listPiCatalog();
  const provider =
    entry.provider === CLAUDE_CODE_PROVIDER_ID
      ? "anthropic"
      : canonicalPiProviderId(entry.provider);
  const key = `${provider}:${entry.id}`;
  return hiddenCatalogKeys.has(key) || !catalogModelServesAgents({ ...entry, provider });
}

const hiddenCatalogKeys = new Set<string>();
const pricedCatalogKeys = new Set<string>();

/** Rakazo credits reserve a call's price before sending it, so they only run a model with one. */
export function creditsCanPriceModel(entry: { provider: string; id: string }): boolean {
  if (modelCreditOfferings()) return Boolean(approvedModelCreditOffering(entry.provider, entry.id));
  listPiCatalog();
  return pricedCatalogKeys.has(`${canonicalPiProviderId(entry.provider)}:${entry.id}`);
}

const catalogProbeBaseUrls = new Map<string, string>();
const catalogBaseUrls = new Map<string, Set<string>>();

const trimBaseUrl = (url: string) => trimEndChars(url.trim(), "/");

/** Whether `url` is one the model registry itself uses for this catalog provider. */
export function isCatalogProviderBaseUrl(provider: string, url: string): boolean {
  listPiCatalog();
  return catalogBaseUrls.get(canonicalPiProviderId(provider))?.has(trimBaseUrl(url)) ?? false;
}

/** Pinned models-list URL for a catalog provider, taken from the model registry. */
export function catalogProviderProbeBaseUrl(provider: string): string | null {
  listPiCatalog();
  return catalogProbeBaseUrls.get(canonicalPiProviderId(provider)) ?? null;
}

const KEY_CHECK_CANCELLED = "Could not verify the API key. Try again.";

/** Refuses only a key the provider rejects; a slow or failing provider is no reason to block saving it. */
export async function verifyCatalogProviderApiKey(
  input: { provider: string; apiKey: string },
  fetchImpl: typeof fetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<void> {
  assertHeaderSafeApiKey(input.apiKey.trim());
  const provider = canonicalPiProviderId(input.provider);
  // Public catalogs cannot establish key validity, so only a provider's own check can.
  const check = modelProviderDefinition(provider)?.keyCheck;
  if (!check) return;
  const requestSignal = deadlineSignal(MODEL_CONNECT_TIMEOUT_MS, signal);
  let response: Response;
  try {
    response = await fetchImpl(check.url, {
      headers: check.headers(input.apiKey.trim()),
      redirect: "error",
      signal: requestSignal,
    });
  } catch {
    // Transport errors may contain the request's credential. Never forward them.
    if (signal?.aborted) throw new ConnectionSetupError(KEY_CHECK_CANCELLED);
    return;
  }
  const rejection = await check.rejection(response, requestSignal);
  cancelResponseBody(response);
  if (signal?.aborted) throw new ConnectionSetupError(KEY_CHECK_CANCELLED);
  if (rejection) {
    throw new ConnectionSetupError(rejection);
  }
}

/**
 * List models for a catalog provider whose registry base URL is pinned.
 * Caller-supplied URLs stay on `probeOpenAiCompatibleModels`, which still
 * rejects public hosts unless the deployment opens that gate.
 */
export async function probeCatalogProviderModels(
  input: { provider: string; apiKey: string },
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): Promise<string[]> {
  const baseUrl = catalogProviderProbeBaseUrl(input.provider);
  if (!baseUrl) throw new ConnectionSetupError("This provider cannot be tested without saving.");
  await verifyCatalogProviderApiKey(input, fetchImpl, signal);
  return probeOpenAiCompatibleModels({ baseUrl, apiKey: input.apiKey }, fetchImpl, signal, {
    allowPublic: true,
    catalogProbe: true,
  });
}

/** Wire protocols whose registry base URL also serves GET {base}/models. */
const CATALOG_PROBE_APIS = new Set(["openai-completions", "openai-responses"]);

function pinnedCatalogProbeBaseUrl(
  providerId: string,
  models: ReadonlyArray<{ api: string; baseUrl?: string }>,
): string | null {
  if (providerId === OPENAI_COMPATIBLE_PROVIDER_ID || providerId === LOCAL_PROVIDER_ID) {
    return null;
  }
  const urls = new Set<string>();
  for (const model of models) {
    if (!CATALOG_PROBE_APIS.has(model.api) || !model.baseUrl) continue;
    const trimmed = model.baseUrl.replace(/\/+$/, "");
    // Account-scoped templates such as {CLOUDFLARE_ACCOUNT_ID} are not probe URLs.
    if (trimmed.includes("{") || trimmed.includes("}")) return null;
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" || url.username || url.password) return null;
    urls.add(trimmed);
  }
  if (urls.size !== 1) return null;
  return [...urls][0] ?? null;
}

export function listPiCatalog(): PiCatalogEntry[] {
  cachedCatalog ??= buildPiCatalog();
  const allowlist = modelProviderAllowlist();
  if (allowlist === null) return cachedCatalog;
  // Built once per distinct list, not once per call: the catalog filters run per entry.
  const key = process.env.RAKAZO_MODEL_PROVIDER_ALLOWLIST?.trim() ?? "";
  if (filteredCatalogKey === key) return filteredCatalogEntries ?? cachedCatalog;
  const entries = cachedCatalog.flatMap((entry) => {
    if (!modelProviderAllowed(allowlist, entry.provider)) return [];
    return entry.endpointPresets
      ? [{ ...entry, endpointPresets: compatibleEndpointPresetsFor(allowlist) }]
      : [entry];
  });
  filteredCatalogKey = key;
  filteredCatalogEntries = entries;
  return entries;
}

let filteredCatalogKey: string | undefined;
let filteredCatalogEntries: PiCatalogEntry[] | undefined;

let cachedCatalog: PiCatalogEntry[] | undefined;

function buildPiCatalog(): PiCatalogEntry[] {
  catalogProbeBaseUrls.clear();
  catalogBaseUrls.clear();
  hiddenCatalogKeys.clear();
  pricedCatalogKeys.clear();
  const models = registerOpenAiCompatibleCatalog(
    registerLocalProvider(applyPiModelCompatibility(piBuiltinModels())),
  );
  const entries: PiCatalogEntry[] = [];
  for (const provider of models.getProviders()) {
    const definition = modelProviderDefinition(provider.id);
    const providerName = definition?.displayName ?? provider.name;
    const apiKey = Boolean(provider.auth.apiKey);
    const oauthAuth = loadProviderOAuth(provider.id);
    const oauth = Boolean(oauthAuth);
    const auth: PiCatalogAuth = apiKey && oauth ? "both" : oauth ? "oauth" : "api-key";
    const signInMeta = definition?.signIn;
    const oauthLabel = signInMeta?.loginLabel ?? oauthAuth?.loginLabel ?? oauthAuth?.name;
    const subscription = Boolean(oauthAuth?.isSubscription);
    const billing = catalogBilling(provider.id, providerName, {
      apiKey,
      oauth,
    });
    const providerModels = provider.getModels();
    const probeBaseUrl = pinnedCatalogProbeBaseUrl(provider.id, providerModels);
    if (probeBaseUrl) catalogProbeBaseUrls.set(provider.id, probeBaseUrl);
    catalogBaseUrls.set(
      provider.id,
      new Set(
        providerModels.flatMap((model) => (model.baseUrl ? [trimBaseUrl(model.baseUrl)] : [])),
      ),
    );
    const modelIds = providerModels.map((model) => model.id);
    const aliasIds = new Set(
      providerModels
        .filter(
          (model) =>
            catalogModelServesAgents(model) &&
            !isLatestModelId(model.id) &&
            latestMarkerStart(model.name || model.id) >= 0,
        )
        .map((model) => model.id),
    );
    const routingFields = definition?.routingFields ?? cloudflareRoutingFields(provider.id);
    for (const model of providerModels) {
      if (!catalogModelServesAgents(model) || isDatedSnapshotOfAlias(model.id, aliasIds))
        hiddenCatalogKeys.add(`${provider.id}:${model.id}`);
      if (maximumModelCallCost(model.cost, 0, 0) !== undefined)
        pricedCatalogKeys.add(`${provider.id}:${model.id}`);
      const thinkingLevels = getSupportedThinkingLevels(model) as ThinkingLevel[];
      entries.push({
        provider: provider.id,
        providerName,
        subscriptionName: definition?.subscriptionName,
        subscriptionNameId: definition?.subscriptionNameId,
        id: model.id,
        recommended: isRecommendedCatalogModel(provider.id, model.id),
        label: catalogModelLabel(model.id, model.name, modelIds),
        billing,
        auth,
        oauthLabel,
        authHint:
          provider.id === OPENAI_COMPATIBLE_PROVIDER_ID ? "Custom server" : signInMeta?.hint,
        ...(definition?.keyPlaceholder ? { keyPlaceholder: definition.keyPlaceholder } : {}),
        subscription,
        signIn: signInMeta?.mode,
        signInSetup: signInMeta?.setup,
        reasoning: Boolean(model.reasoning),
        thinkingLevels,
        // Compatibility metadata does not prove a model is served by a user's
        // endpoint. Keep each custom connection scoped to its entered model ID.
        // Its image support is the connection's own setting, not the catalog's.
        ...(provider.id === OPENAI_COMPATIBLE_PROVIDER_ID
          ? { placeholder: true, endpointPresets: COMPATIBLE_ENDPOINT_PRESETS }
          : {
              images: model.input.includes("image"),
              contextWindow: model.contextWindow,
              maxTokens: model.maxTokens,
            }),
        ...(probeBaseUrl ? { catalogProbe: true } : {}),
        ...(routingFields ? { routingFields } : {}),
        ...(definition?.dataRetentionControl ? { dataRetentionControl: true as const } : {}),
      });
    }
  }

  const envDefaultModel = process.env.PI_DEFAULT_MODEL?.trim();
  const envDefaultProvider = process.env.PI_DEFAULT_PROVIDER?.trim() || "openrouter";
  if (
    envDefaultProvider === "openrouter" &&
    envDefaultModel &&
    !models.getModel("openrouter", envDefaultModel)
  ) {
    entries.unshift({
      provider: "openrouter",
      providerName: "OpenRouter",
      id: envDefaultModel,
      label: catalogModelLabel(envDefaultModel),
      billing: `Configured via PI_DEFAULT_MODEL (${envDefaultModel}).`,
      auth: "api-key",
      subscription: false,
      reasoning: true,
      thinkingLevels: ["off", "minimal", "low", "medium", "high"],
      contextWindow: DEFAULT_MODEL_CONTEXT_WINDOW,
      live: true,
      ...(modelProviderDefinition("openrouter")?.dataRetentionControl
        ? { dataRetentionControl: true as const }
        : {}),
    });
  }

  return entries;
}

/**
 * Trailing upstream "latest" marker: "Claude Opus 4.5 (latest)", "Gemini Flash Latest",
 * "foo-latest", or an alias parenthetical like "Qwen Max Latest (Qwen3.8 Max)".
 */
const LATEST_MARKER = /\blatest\b\s*(?:\)\s*)?(?:\([^)]*\)\s*)?$/i;

/** Where the marker starts, with the spaces, brackets and dashes before it, or -1. */
function latestMarkerStart(label: string): number {
  const match = LATEST_MARKER.exec(label);
  if (!match) return -1;
  let start = match.index;
  while (start > 0 && /[\s(/-]/.test(label[start - 1]!)) start--;
  return start;
}

/**
 * Upstream marks floating alias ids with a trailing "latest". That is an alias marker, not a
 * recency claim, so it lands on families like Claude Opus 4.5 while the actually newest models
 * (Claude Opus 5, Claude Fable 5) carry no marker at all. Read straight off a picker it says the
 * opposite of the truth: strip it on versioned ids (whose dated snapshot twins are hidden from
 * pickers) and mark explicit `-latest` / `/latest` floating ids as "(auto-updates)".
 *
 * Likewise, when an undated rolling model id (with no dated snapshot sibling) carries a trailing
 * snapshot date in its bundled display name (e.g. `deepseek-v4.1-flash` labeled
 * `DeepSeek V4.1 Flash 1017`), the provider can advance the model behind that id in place while
 * the bundled date stays stale. Strip that trailing date unless the id itself pins it or sits
 * beside a dated sibling.
 */
export function catalogModelLabel(
  id: string,
  name?: string,
  providerModelIds: readonly string[] = [],
): string {
  const label = name || id;
  const marker = latestMarkerStart(label);
  if (marker >= 0) {
    const base = label.slice(0, marker).trim();
    if (!base) return label;
    return isLatestModelId(id) ? `${base} (auto-updates)` : base;
  }
  const snapshot = trailingSnapshotDate(label);
  if (
    snapshot &&
    !idHasSnapshotDate(id, snapshot.digits) &&
    !isLatestModelId(id) &&
    !hasDatedSibling(id, providerModelIds)
  ) {
    return label.slice(0, snapshot.start);
  }
  return label;
}

/** Trailing 4-, 6-, or 8-digit snapshot date token preceded by whitespace and a non-empty base. */
function trailingSnapshotDate(label: string): { start: number; digits: string } | undefined {
  let end = label.length;
  while (end > 0 && /\s/.test(label[end - 1]!)) end--;
  let digitStart = end;
  while (digitStart > 0 && /[0-9]/.test(label[digitStart - 1]!)) digitStart--;
  const digitLen = end - digitStart;
  if (digitLen !== 4 && digitLen !== 6 && digitLen !== 8) return undefined;
  if (digitStart === 0 || !/\s/.test(label[digitStart - 1]!)) return undefined;
  let baseEnd = digitStart;
  while (baseEnd > 0 && /\s/.test(label[baseEnd - 1]!)) baseEnd--;
  if (baseEnd === 0) return undefined;
  return { start: baseEnd, digits: label.slice(digitStart, end) };
}

function idHasSnapshotDate(id: string, digits: string): boolean {
  let idx = id.indexOf(digits);
  while (idx !== -1) {
    const beforeOk = idx === 0 || !/[0-9]/.test(id[idx - 1]!);
    const afterIdx = idx + digits.length;
    const afterOk = afterIdx === id.length || !/[0-9]/.test(id[afterIdx]!);
    if (beforeOk && afterOk) return true;
    idx = id.indexOf(digits, idx + 1);
  }
  return false;
}

const DATED_SNAPSHOT_SUFFIX = /^(.*)-(\d{4,8})$/;

function isLatestModelId(id: string): boolean {
  return /[-/]latest$/i.test(id);
}

/**
 * Whether an undated id sits beside a dated sibling (`-2508`, `-260401`, `-20251001`). A variant
 * like `-preview` or `-fast` is its own pinned model, not a snapshot of this one.
 */
function hasDatedSibling(id: string, providerModelIds: readonly string[]): boolean {
  return providerModelIds.some(
    (other) => other.startsWith(`${id}-`) && /^\d{4,8}$/.test(other.slice(id.length + 1)),
  );
}

/**
 * A dated snapshot whose undated sibling is an explicit alias (e.g. `claude-opus-4-5-20251101`
 * beside `claude-opus-4-5` named "Claude Opus 4.5 (latest)"). Distinct dated releases whose
 * undated sibling is not marked as an alias (such as `DeepSeek-R1-0528` beside `DeepSeek-R1`)
 * stay offered.
 */
function isDatedSnapshotOfAlias(id: string, aliasIds: ReadonlySet<string>): boolean {
  const match = DATED_SNAPSHOT_SUFFIX.exec(id);
  return Boolean(match?.[1] && aliasIds.has(match[1]));
}

function catalogBilling(
  providerId: string,
  name: string,
  opts: { apiKey: boolean; oauth: boolean },
) {
  const signInMeta = modelProviderDefinition(providerId)?.signIn;
  if (signInMeta) return signInMeta.billing;
  if (providerId === LOCAL_PROVIDER_ID) {
    return "Runs on infrastructure configured by the server operator. No model charges from Rakazo.";
  }
  if (providerId === OPENAI_COMPATIBLE_PROVIDER_ID) {
    return "Runs on a URL you control. Rakazo does not pay for model usage.";
  }
  if (opts.oauth && !opts.apiKey) {
    return `${name} subscription login is not in the Rakazo UI yet. Skip if this deployment already has credentials.`;
  }
  if (opts.apiKey) {
    return `Uses your ${name} API key. Rakazo does not pay for model usage.`;
  }
  return `Uses your ${name} key. Rakazo does not pay for model usage.`;
}

export const scriptedCatalogEntry: PiCatalogEntry = {
  provider: "scripted",
  providerName: "Scripted",
  id: "scripted",
  label: "Scripted runtime (local verification)",
  billing: "No model charges. Deterministic fixture for tests.",
  auth: "api-key",
  subscription: false,
};
