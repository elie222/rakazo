import type { Model, MutableModels, Provider, ProviderStreams } from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { normalizeOpenAiCompatibleBaseUrl } from "@rakazo/contracts";
import { cancelResponseBody, readBoundedJsonResponse } from "@rakazo/core";
import type { Dispatcher } from "undici";
import type { ListedModelDetails } from "../../../models/endpoints/listed-model-details.js";
import { listedModelDetails } from "../../../models/endpoints/listed-model-details.js";
import { pacerTokensPerMinute } from "../../../models/endpoints/token-pacer.js";
import { declaredVisionModelIds, inputModalities } from "../../../models/model-modalities.js";
import { createNodeFetchDispatcher } from "../../../network/proxy-dispatcher.js";
import { fetchPairedWithDispatcher } from "../../../network/undici-fetch.js";
import { MODEL_STREAM_AGENT_TIMEOUTS, REASONING_MODEL_MAX_TOKENS } from "../pi-runtime-limits.js";
import { splitLeadingThinkBlock } from "../stream/pi-think-tags.js";
import {
  LOCAL_PROVIDER_ID,
  localModelEntries,
  localModelIds,
  localModelsApiKey,
} from "./pi-local-provider-id.js";

/** Reasoning effort names for an OpenAI-style chat completions server that accepts them. */
export const REASONING_THINKING_LEVELS: Model<"openai-completions">["thinkingLevelMap"] = {
  off: "none",
  xhigh: "xhigh",
  max: "max",
};

/**
 * Local OpenAI-compatible model server (Ollama, LM Studio, llama.cpp, MLX).
 * Without RAKAZO_LOCAL_MODELS_API_KEY the server is keyless, but `resolve` returns
 * a placeholder because Models hides providers with no resolvable auth.
 */
export { LOCAL_PROVIDER_ID };

/** Model ids the local server serves with vision, declared by the operator. */
export const LOCAL_VISION_MODELS_ENV = "RAKAZO_LOCAL_VISION_MODELS";

export function localVisionModelIds(): ReadonlySet<string> {
  return declaredVisionModelIds(LOCAL_VISION_MODELS_ENV);
}

/** Model ids the local server serves with OpenAI-style `reasoning_effort`, declared by the operator. */
export const LOCAL_REASONING_MODELS_ENV = "RAKAZO_LOCAL_REASONING_MODELS";

const DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
const DEFAULT_CONTEXT_WINDOW = 32_768;
const DEFAULT_MAX_TOKENS = 4_096;
const LOCAL_MODEL_DETAILS_TIMEOUT_MS = 2_000;
const LOCAL_MODEL_DETAILS_MAX_BYTES = 256 * 1024;
const LOCAL_MODEL_DETAILS_TTL_MS = 60_000;
const LOCAL_MODEL_DETAILS_FAILURE_TTL_MS = 10_000;

type LocalModelDetails = ReadonlyMap<string, ListedModelDetails>;
let localModelDetailsCache:
  | {
      baseUrl: string;
      apiKey: string | undefined;
      expiresAt: number;
      value: Promise<LocalModelDetails>;
    }
  | undefined;

export function localBaseUrl(): string {
  const value = process.env.RAKAZO_LOCAL_MODELS_URL?.trim() || DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("RAKAZO_LOCAL_MODELS_URL must be an absolute HTTP(S) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("RAKAZO_LOCAL_MODELS_URL must be an absolute HTTP(S) URL");
  }
  if (url.username || url.password) {
    throw new Error(
      "RAKAZO_LOCAL_MODELS_URL must not contain credentials; set RAKAZO_LOCAL_MODELS_API_KEY instead",
    );
  }
  return normalizeOpenAiCompatibleBaseUrl(value);
}

/** Throws instead of `Number(x) || default`, which would swallow a typo or accept a negative window. */
function tokenLimit(name: string, fallback: number, reported?: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  // A plain number caps discovery. "auto:N" uses N only when discovery has no value.
  const automatic = raw.startsWith("auto:");
  const value = Number(automatic ? raw.slice(5) : raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, received "${raw}"`);
  }
  return automatic ? (reported ?? value) : value;
}

function localModel({ id, name }: { id: string; name: string }): Model<"openai-completions"> {
  // Same comma-separated id list as the vision opt-in.
  const reasoning = declaredVisionModelIds(LOCAL_REASONING_MODELS_ENV).has(id);
  return {
    id,
    name,
    api: "openai-completions",
    provider: LOCAL_PROVIDER_ID,
    baseUrl: localBaseUrl(),
    reasoning,
    compat: reasoning
      ? { supportsDeveloperRole: false, supportsReasoningEffort: true, thinkingFormat: "openai" }
      : { supportsDeveloperRole: false, supportsReasoningEffort: false },
    ...(reasoning ? { thinkingLevelMap: { ...REASONING_THINKING_LEVELS } } : {}),
    input: inputModalities(localVisionModelIds().has(id)),
    // Runs on the operator's own hardware, so there is nothing to bill.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...localModelLimits({}),
  };
}

/** Configured limits are ceilings. Defaults only fill gaps in the listing. */
export function localModelLimits(
  config: { contextWindow?: number; maxTokens?: number },
  listed?: ListedModelDetails,
) {
  function limit(name: string, fallback: number, configured?: number, reported?: number) {
    return Math.min(
      tokenLimit(name, configured ?? fallback, reported),
      configured ?? Infinity,
      reported ?? Infinity,
    );
  }
  return {
    contextWindow: limit(
      "RAKAZO_LOCAL_CONTEXT_WINDOW",
      listed?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      config.contextWindow,
      listed?.contextWindow,
    ),
    maxTokens: limit(
      "RAKAZO_LOCAL_MAX_TOKENS",
      listed?.maxTokens === undefined ? DEFAULT_MAX_TOKENS : REASONING_MODEL_MAX_TOKENS,
      config.maxTokens,
      listed?.maxTokens,
    ),
  };
}

async function fetchLocalModelDetails(
  baseUrl: string,
  apiKey: string | undefined,
): Promise<LocalModelDetails> {
  try {
    const signal = AbortSignal.timeout(LOCAL_MODEL_DETAILS_TIMEOUT_MS);
    const response = await localModelFetch()(new URL("models", `${baseUrl}/`), {
      headers: {
        Accept: "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      cancelResponseBody(response);
      return new Map();
    }
    const body = await readBoundedJsonResponse<{ data?: unknown }>(
      response,
      LOCAL_MODEL_DETAILS_MAX_BYTES,
      signal,
    );
    if (!Array.isArray(body?.data)) return new Map();

    const allowed = new Set(localModelIds());
    const seen = new Set<string>();
    const details = new Map<string, ListedModelDetails>();
    for (const entry of body.data) {
      const row = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
      const id = typeof row.id === "string" ? row.id.trim() : "";
      if (!id || !allowed.has(id)) continue;
      if (seen.has(id)) {
        details.delete(id);
        continue;
      }
      seen.add(id);
      const parsed = listedModelDetails(entry);
      if (parsed.contextWindow !== undefined || parsed.maxTokens !== undefined)
        details.set(id, parsed);
    }
    return details;
  } catch {
    return new Map();
  }
}

/** Reads only operator-configured local models; failures are cached briefly and never block a run. */
export function readLocalModelDetails(signal?: AbortSignal): Promise<LocalModelDetails> {
  if (signal?.aborted) return Promise.resolve(new Map());
  const baseUrl = localBaseUrl();
  const apiKey = localModelsApiKey();
  const cached = localModelDetailsCache;
  if (cached?.baseUrl === baseUrl && cached.apiKey === apiKey && cached.expiresAt > Date.now())
    return cached.value;
  const entry = {
    baseUrl,
    apiKey,
    expiresAt: Infinity,
    value: fetchLocalModelDetails(baseUrl, apiKey).then((details) => {
      entry.expiresAt =
        Date.now() +
        (details.size ? LOCAL_MODEL_DETAILS_TTL_MS : LOCAL_MODEL_DETAILS_FAILURE_TTL_MS);
      return details;
    }),
  };
  localModelDetailsCache = entry;
  return entry.value;
}

let localDispatcher: Dispatcher | undefined;

/** A queued local server can stay silent for minutes; the runtime's own timeouts bound it. */
export function localModelFetch(baseFetch?: typeof globalThis.fetch): typeof globalThis.fetch {
  localDispatcher ??= createNodeFetchDispatcher(MODEL_STREAM_AGENT_TIMEOUTS);
  const dispatcher = localDispatcher;
  const transport = fetchPairedWithDispatcher(baseFetch);
  return (input, init) =>
    transport(input, { ...init, dispatcher } as RequestInit & { dispatcher: Dispatcher });
}

function localApi(): ProviderStreams {
  const api = openAICompletionsApi();
  return {
    stream: (model, context, options) =>
      splitLeadingThinkBlock(
        api.stream(model, context, { ...options, fetch: localModelFetch(options?.fetch) }),
      ),
    streamSimple: (model, context, options) =>
      splitLeadingThinkBlock(
        api.streamSimple(model, context, { ...options, fetch: localModelFetch(options?.fetch) }),
      ),
  };
}

export function localProvider(): Provider | undefined {
  const models = localModelEntries();
  if (!models.length) return undefined;
  // Fail on a bad pacing limit with the other token limits, not on the first model call.
  pacerTokensPerMinute(LOCAL_PROVIDER_ID);
  return createProvider({
    id: LOCAL_PROVIDER_ID,
    name: "Local (Ollama / LM Studio)",
    baseUrl: localBaseUrl(),
    auth: {
      apiKey: {
        name: "Local model server",
        resolve: async () => ({
          auth: { apiKey: localModelsApiKey() ?? "local", baseUrl: localBaseUrl() },
          source: "local model server",
        }),
      },
    },
    models: models.map(localModel),
    api: localApi(),
  });
}

export function registerLocalProvider(models: MutableModels): MutableModels {
  const provider = localProvider();
  if (provider) models.setProvider(provider);
  return models;
}
