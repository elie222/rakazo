import { lookup } from "node:dns/promises";
import type { LookupFunction } from "node:net";
import type {
  Api,
  AssistantMessageEventStream,
  Model,
  MutableModels,
  Provider,
  ProviderStreams,
  StreamOptions,
} from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { ModelApiProtocol, ThinkingLevel } from "@rakazo/contracts";
import {
  ConnectionSetupError,
  DEFAULT_MODEL_CONTEXT_WINDOW,
  DEFAULT_MODEL_MAX_TOKENS,
  ipVersion,
  isCloudMetadataAddress,
  isLinkLocalAddress,
  isNonPublicAddress,
  MODEL_KEY_REJECTED_ERROR,
  modelOutputLeavesInputRoom,
  parseModelHeaders,
  ThinkingLevelSchema,
  withModelDefaults,
} from "@rakazo/contracts";
import { isAbortError, modelNameContainsSecret } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { Dispatcher } from "undici";
import { Agent } from "undici";
import { CODEX_CLIENT_VERSION } from "../../../models/endpoints/codex-model-fields.js";
import type { ListedModelDetails } from "../../../models/endpoints/listed-model-details.js";
import { listedModelDetails } from "../../../models/endpoints/listed-model-details.js";
import type { OpenAiCompatibleUrlPolicy } from "../../../models/endpoints/openai-compatible-url.js";
import {
  assertAllowedOpenAiCompatibleRequestUrl,
  assertAllowedOpenAiCompatibleUrl,
  assertHttpsForKeyedOpenAiCompatibleUrl,
  isPrivateOpenAiCompatibleHostname,
  loopbackOnHost,
  normalizeOpenAiCompatibleBaseUrl,
  OPENAI_COMPATIBLE_PROVIDER_ID,
  PRIVATE_MODEL_ENDPOINT_MESSAGE,
} from "../../../models/endpoints/openai-compatible-url.js";
import { declaredVisionModelIds, inputModalities } from "../../../models/model-modalities.js";
import { releaseTransportWithBody } from "../../../network/local-service-endpoint.js";
import type { ResolvedAddress, ResolveHostname } from "../../../network/network-address.js";
import { createAddressCheckedLookup } from "../../../network/network-address.js";
import {
  ADDRESS_ATTEMPT_TIMEOUT_MS,
  captureProxySettings,
  createCheckedProxyDispatcher,
} from "../../../network/proxy-dispatcher.js";
import { dispatcherFetch, fetchPairedWithDispatcher } from "../../../network/undici-fetch.js";
import {
  MODEL_CONNECT_TIMEOUT_MS,
  MODEL_STREAM_AGENT_TIMEOUTS,
  modelConnectTimeoutMs,
  REASONING_MODEL_MAX_TOKENS,
} from "../pi-runtime-limits.js";
import { splitLeadingThinkBlock } from "../stream/pi-think-tags.js";
import { guardToolCallNames } from "../tools/pi-tool-call-guard.js";
import type { GeminiListedModel } from "./pi-compatible-gemini.js";
import {
  compatibleGeminiModel,
  geminiApi,
  geminiBaseUrl,
  geminiFetch,
  geminiModelsPage,
} from "./pi-compatible-gemini.js";
import {
  compatibleTransportTls,
  GATEWAY_KEEP_ALIVE,
  withCompatibleTransport,
} from "./pi-compatible-transport-pool.js";
import { REASONING_THINKING_LEVELS } from "./pi-local-provider.js";

export { OPENAI_COMPATIBLE_PROVIDER_ID };

/** Placeholder catalog model id; users enter the real id when connecting. */
export const OPENAI_COMPATIBLE_CATALOG_MODEL_ID = "custom";

/** Model ids this endpoint serves with vision, declared by the operator. */
export const OPENAI_COMPATIBLE_VISION_MODELS_ENV = "RAKAZO_OPENAI_COMPATIBLE_VISION_MODELS";

export function openAiCompatibleVisionModelIds(): ReadonlySet<string> {
  return declaredVisionModelIds(OPENAI_COMPATIBLE_VISION_MODELS_ENV);
}

/** Custom endpoints can be aggregators; keep their discovery bounded below pinned catalogs. */
const MAX_MODELS_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MODEL_IDS = 4_000;
/** Pinned catalogs and hosted presets (OpenRouter is ~1 MiB). Custom URLs keep the tight caps. */
const CATALOG_MAX_MODELS_RESPONSE_BYTES = 8 * 1024 * 1024;
const CATALOG_MAX_MODEL_IDS = 8_000;
const MAX_MODEL_ID_LENGTH = 256;

function modelsProbeLimits(catalogProbe?: boolean): { maxBytes: number; maxModelIds: number } {
  return catalogProbe
    ? { maxBytes: CATALOG_MAX_MODELS_RESPONSE_BYTES, maxModelIds: CATALOG_MAX_MODEL_IDS }
    : { maxBytes: MAX_MODELS_RESPONSE_BYTES, maxModelIds: MAX_MODEL_IDS };
}

const OPENAI_COMPAT_BASE = "http://127.0.0.1:1/v1";
/** The version the Anthropic SDK pins; mirrored by the keyless-server probe. */
const ANTHROPIC_MESSAGES_VERSION = "2023-06-01";
const resolveHostname: ResolveHostname = (hostname) =>
  lookup(hostname, { all: true, verbatim: true });

type CompatibleApi =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";

export function openAiCompatibleModel(
  id: string,
  baseUrl: string,
  reasoning = false,
  acceptsImages = false,
  // A thinking model spends its output on thinking too, so it gets the wider default.
  maxTokens = reasoning ? REASONING_MODEL_MAX_TOKENS : DEFAULT_MODEL_MAX_TOKENS,
  contextWindow = DEFAULT_MODEL_CONTEXT_WINDOW,
  apiProtocol: ModelApiProtocol = "chat-completions",
  thinkingLevels?: ThinkingLevel[],
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number } = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  },
): Model<CompatibleApi> {
  const common = {
    id,
    name: id,
    provider: OPENAI_COMPATIBLE_PROVIDER_ID,
    reasoning,
    input: inputModalities(acceptsImages),
    cost,
    contextWindow,
    maxTokens,
  };
  if (apiProtocol === "google-generative-ai") {
    return {
      ...common,
      api: apiProtocol,
      baseUrl: geminiBaseUrl(baseUrl),
      thinkingLevelMap: compatibleGeminiModel(id)?.thinkingLevelMap,
    };
  }
  if (apiProtocol === "anthropic-messages") {
    return {
      ...common,
      api: apiProtocol,
      baseUrl: anthropicMessagesBaseUrl(baseUrl),
      ...anthropicCatalogThinking(id),
    };
  }
  return {
    ...common,
    api: apiProtocol === "responses" ? "openai-responses" : "openai-completions",
    baseUrl,
    compat: {
      // `store: false` is already the default, and Google's endpoint rejects the field.
      supportsStore: false,
      supportsDeveloperRole: false,
      // Responses can make optional fields required when `strict` is omitted.
      // Let Pi send `strict: false` unless the tool opts into constrained sampling.
      ...(apiProtocol === "responses" ? { supportsStrictMode: true } : {}),
      supportsReasoningEffort: reasoning,
      thinkingFormat: "openai",
    },
    thinkingLevelMap: !reasoning
      ? { off: "none" }
      : thinkingLevels?.length
        ? Object.fromEntries(
            ThinkingLevelSchema.options.map((level) => [
              level,
              thinkingLevels.includes(level) ? (level === "off" ? "none" : level) : null,
            ]),
          )
        : { ...REASONING_THINKING_LEVELS },
  };
}

let anthropicCatalog: ReturnType<typeof builtinModels> | undefined;
export function compatibleMessagesModel(id: string) {
  anthropicCatalog ??= builtinModels();
  const model = anthropicCatalog.getModel("anthropic", id) as
    | Model<"anthropic-messages">
    | undefined;
  return model?.api === "anthropic-messages" ? model : undefined;
}

/**
 * The built-in Anthropic catalog's thinking settings for the same model id, if any. Only the
 * thinking shape is copied: the catalog's other flags (mid-conversation effort and system
 * messages, fallbacks) describe Anthropic's own API, which a compatible endpoint may not accept.
 */
function anthropicCatalogThinking(
  id: string,
): Pick<Model<"anthropic-messages">, "compat" | "thinkingLevelMap"> {
  const known = compatibleMessagesModel(id);
  if (!known) return {};
  return {
    ...(known.compat?.forceAdaptiveThinking ? { compat: { forceAdaptiveThinking: true } } : {}),
    ...(known.thinkingLevelMap ? { thinkingLevelMap: known.thinkingLevelMap } : {}),
  };
}

/**
 * The Anthropic SDK appends `/v1/messages` itself, so the endpoint it gets must
 * not carry the `/v1` the normalized OpenAI-style base URL ends with.
 */
function anthropicMessagesBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/v1\/*$/, "");
  return url.toString().replace(/\/$/, "");
}

function openAiCompatibleProvider(
  models: Model<CompatibleApi>[],
  policy: { allowPrivate?: boolean; headers?: Record<string, string> } = {},
): Provider {
  const api = (protocol: string) => {
    if (protocol === "openai-responses") return openAIResponsesApi();
    if (protocol === "anthropic-messages") return anthropicMessagesApi();
    if (protocol === "google-generative-ai") return geminiApi();
    return openAICompletionsApi();
  };
  // Guard the fetch the caller supplied (the runtime's seam for tests) or the
  // dispatcher-matched default; never the bare global.
  const streamPolicy = { ...policy, modelStream: true };
  const guardedFetch = (model: Model<Api>, options?: StreamOptions): typeof fetch => {
    const send = createOpenAiCompatibleFetch(options?.fetch, undefined, streamPolicy);
    return model.api === "google-generative-ai"
      ? geminiFetch(send, model, options?.onResponse)
      : send;
  };
  // Only chat completions carries thoughts inside the answer text; the other protocols have
  // their own reasoning blocks.
  const answerOnly = (model: Model<Api>, stream: AssistantMessageEventStream) =>
    model.api === "openai-completions" ? splitLeadingThinkBlock(stream) : stream;
  // Pi uses exact model names to choose the Gemini thinking fields.
  const wireModel = (model: Model<Api>) =>
    model.api === "google-generative-ai" && model.id.startsWith("models/")
      ? { ...model, id: model.id.slice("models/".length) }
      : model;
  const safeApi: ProviderStreams = {
    stream: (model, context, options) =>
      answerOnly(
        model,
        api(model.api).stream(wireModel(model), context, {
          ...options,
          fetch: guardedFetch(model, options),
        }),
      ),
    streamSimple: (model, context, options) =>
      answerOnly(
        model,
        api(model.api).streamSimple(wireModel(model), context, {
          ...options,
          fetch: guardedFetch(model, options),
        }),
      ),
  };
  return createProvider({
    id: OPENAI_COMPATIBLE_PROVIDER_ID,
    name: "OpenAI-compatible",
    baseUrl: models[0]?.baseUrl ?? OPENAI_COMPAT_BASE,
    auth: {
      apiKey: {
        name: "OpenAI-compatible server",
        resolve: async () => ({
          auth: { apiKey: "local" },
          source: "OpenAI-compatible endpoint",
        }),
      },
    },
    models,
    api: safeApi,
  });
}

export function createOpenAiCompatibleLookup(
  url: URL,
  resolve: ResolveHostname = resolveHostname,
  opts?: { allowPrivate?: boolean },
): LookupFunction {
  return createAddressCheckedLookup(resolve, openAiCompatibleAddressCheck(url, opts));
}

function openAiCompatibleAddressCheck(
  url: URL,
  opts?: { allowPrivate?: boolean },
): (addresses: ResolvedAddress[]) => void {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const privateHostname = isPrivateOpenAiCompatibleHostname(hostname);
  if (privateHostname && opts?.allowPrivate !== true) {
    throw new ConnectionSetupError(PRIVATE_MODEL_ENDPOINT_MESSAGE);
  }
  return (addresses) => {
    if (addresses.length === 0)
      throw new ConnectionSetupError("Model server did not resolve to an address");
    if (addresses.some((entry) => isCloudMetadataAddress(entry.address))) {
      throw new ConnectionSetupError(
        "Model server hostname resolved to a blocked metadata address",
      );
    }
    if (privateHostname) {
      if (
        addresses.some(
          (entry) =>
            ipVersion(entry.address) === 0 ||
            !isNonPublicAddress(entry.address) ||
            isLinkLocalAddress(entry.address),
        )
      ) {
        throw new ConnectionSetupError(
          "Local model server hostname resolved outside the private network",
        );
      }
      return;
    }
    if (addresses.some((entry) => isNonPublicAddress(entry.address))) {
      throw new ConnectionSetupError("Public model server hostname resolved to a private address");
    }
  };
}

function isAuthHeader(name: string, value: string | null | undefined): boolean {
  const lower = name.toLowerCase();
  return (
    (lower === "authorization" || lower === "x-api-key" || lower === "x-goog-api-key") &&
    Boolean(value)
  );
}

function headersCarryAuthorization(headers: HeadersInit): boolean {
  const entries =
    headers instanceof Headers || Array.isArray(headers) ? [...headers] : Object.entries(headers);
  return entries.some(([name, value]) => isAuthHeader(name, value));
}

/** Matches fetch: when init.headers is set it replaces Request headers entirely. */
function requestCarriesAuthorization(input: RequestInfo | URL, init?: RequestInit): boolean {
  if (init?.headers !== undefined) return headersCarryAuthorization(init.headers);
  return input instanceof Request ? headersCarryAuthorization(input.headers) : false;
}

export function createOpenAiCompatibleFetch(
  baseFetch: typeof globalThis.fetch = dispatcherFetch,
  resolve: ResolveHostname = resolveHostname,
  opts?: OpenAiCompatibleUrlPolicy & {
    headers?: Record<string, string>;
    /** Model streams leave both waits to the runtime's own timeouts. */
    modelStream?: boolean;
  },
): typeof globalThis.fetch {
  return async (input, init) => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const url = assertAllowedOpenAiCompatibleRequestUrl(
      loopbackOnHost(assertAllowedOpenAiCompatibleRequestUrl(rawUrl, opts)).href,
      opts,
    );
    const customHeaders = opts?.headers === undefined ? undefined : parseModelHeaders(opts.headers);
    if (requestCarriesAuthorization(input, init) || Object.keys(customHeaders ?? {}).length > 0) {
      assertHttpsForKeyedOpenAiCompatibleUrl(
        url,
        requestCarriesAuthorization(input, init) ? "present" : undefined,
        Object.keys(customHeaders ?? {}).length > 0,
      );
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const responseTimeouts = opts?.modelStream ? MODEL_STREAM_AGENT_TIMEOUTS : undefined;
    const direct = isPrivateOpenAiCompatibleHostname(hostname);
    const connectTimeout = modelConnectTimeoutMs();
    const transport = fetchPairedWithDispatcher(baseFetch);
    const send = async (dispatcher: Dispatcher) => {
      const requestInit = await requestInitFor(input, init);
      let headers = requestInit.headers;
      if (customHeaders !== undefined && Object.keys(customHeaders).length > 0) {
        const merged = new Headers(headers);
        for (const [name, value] of Object.entries(customHeaders)) merged.set(name, value);
        headers = merged;
      }
      return transport(url, {
        ...requestInit,
        headers,
        redirect: "error",
        dispatcher,
      } as RequestInit & { dispatcher: Dispatcher });
    };

    const proxy = direct ? undefined : captureProxySettings();
    const createDispatcher = (
      tlsPolicy?: ReturnType<typeof compatibleTransportTls>,
    ): Dispatcher => {
      const tls = tlsPolicy && {
        rejectUnauthorized: tlsPolicy.rejectUnauthorized,
        ...(tlsPolicy.certificates && { ca: [...tlsPolicy.certificates] }),
      };
      if (proxy) {
        return createCheckedProxyDispatcher(
          resolve,
          openAiCompatibleAddressCheck(url, opts),
          connectTimeout,
          responseTimeouts,
          tls && {
            proxy,
            tls,
            servername: ipVersion(hostname) === 0 ? hostname : undefined,
            keepAlive: GATEWAY_KEEP_ALIVE,
          },
        );
      }
      return new Agent({
        ...responseTimeouts,
        ...(tls && GATEWAY_KEEP_ALIVE),
        connect: {
          timeout: connectTimeout,
          ...tls,
          autoSelectFamilyAttemptTimeout: ADDRESS_ATTEMPT_TIMEOUT_MS,
          ...(ipVersion(hostname) === 0
            ? { lookup: createOpenAiCompatibleLookup(url, resolve, opts) }
            : {}),
        },
      });
    };

    if (transport === dispatcherFetch) {
      const tls = compatibleTransportTls();
      const signal =
        init?.signal === undefined && input instanceof Request ? input.signal : init?.signal;
      return withCompatibleTransport(
        resolve,
        [url.origin, opts?.allowPrivate === true, opts?.modelStream === true, connectTimeout],
        proxy,
        () => createDispatcher(tls),
        send,
        signal,
      );
    }

    const dispatcher = createDispatcher();
    try {
      const response = await send(dispatcher);
      return releaseTransportWithBody(response, () => dispatcher.close());
    } catch (error) {
      await bestEffort("destroy compatible gateway transport", dispatcher.destroy());
      throw error;
    }
  };
}

/** The base fetch comes from the undici package, which recognizes only its own
 * Request class and reads a global Request as the string "[object Request]".
 * Flatten Request inputs to a URL plus init, with init overriding the
 * Request's fields the way fetch itself merges them. */
async function requestInitFor(input: RequestInfo | URL, init?: RequestInit): Promise<RequestInit> {
  if (!(input instanceof Request)) return init ?? {};
  const request = new Request(input, init);
  const body =
    request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
  return {
    method: request.method,
    headers: request.headers,
    body,
    signal: request.signal,
  };
}

/** Always-visible catalog provider with a placeholder model entry. */
export function openAiCompatibleCatalogProvider(): Provider {
  // The vision gate resolves against this catalog, not the per-run registry, so
  // declared vision models are registered here too. A declared placeholder id
  // upgrades the placeholder in place: Models.getModel returns the first match.
  const visionIds = openAiCompatibleVisionModelIds();
  const placeholderAcceptsImages = visionIds.has(OPENAI_COMPATIBLE_CATALOG_MODEL_ID);
  const visionModels = [...visionIds]
    .filter((id) => id !== OPENAI_COMPATIBLE_CATALOG_MODEL_ID)
    .map((id) => openAiCompatibleModel(id, OPENAI_COMPAT_BASE, false, true));
  return openAiCompatibleProvider([
    {
      ...openAiCompatibleModel(
        OPENAI_COMPATIBLE_CATALOG_MODEL_ID,
        OPENAI_COMPAT_BASE,
        false,
        placeholderAcceptsImages,
      ),
      name: "Custom model id",
    },
    ...visionModels,
  ]);
}

export function registerOpenAiCompatibleCatalog(models: MutableModels): MutableModels {
  models.setProvider(openAiCompatibleCatalogProvider());
  return guardToolCallNames(models, OPENAI_COMPATIBLE_PROVIDER_ID);
}

export function registerOpenAiCompatibleRuntime(
  models: MutableModels,
  opts: {
    modelId: string;
    baseUrl: string;
    apiProtocol?: ModelApiProtocol;
    headers?: Record<string, string>;
    reasoning?: boolean;
    thinkingLevels?: ThinkingLevel[];
    acceptsImages?: boolean;
    maxTokens?: number;
    contextWindow?: number;
    cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
    /** Explicit operator authorization for private endpoints. */
    allowPrivate?: boolean;
  },
): MutableModels {
  const baseUrl = normalizeOpenAiCompatibleBaseUrl(opts.baseUrl);
  const modelId = opts.modelId.trim();
  const acceptsImages = opts.acceptsImages ?? openAiCompatibleVisionModelIds().has(modelId);
  models.setProvider(
    openAiCompatibleProvider(
      [
        openAiCompatibleModel(
          modelId,
          baseUrl,
          opts.reasoning,
          acceptsImages,
          opts.maxTokens,
          opts.contextWindow,
          opts.apiProtocol,
          opts.thinkingLevels,
          opts.cost,
        ),
      ],
      { allowPrivate: opts.allowPrivate, headers: opts.headers },
    ),
  );
  return guardToolCallNames(models, OPENAI_COMPATIBLE_PROVIDER_ID);
}

export type OpenAiCompatibleConnectInput = {
  provider: string;
  baseUrl?: string;
  modelId?: string;
  apiKey?: string;
  headers?: Record<string, string>;
};

export function prepareOpenAiCompatibleConnect(
  input: OpenAiCompatibleConnectInput,
  policy?: { allowPrivate?: boolean },
): {
  baseUrl: string;
  modelId: string;
  apiKey?: string;
} {
  const baseUrl = input.baseUrl?.trim();
  const modelId = input.modelId?.trim();
  if (!baseUrl) throw new Error("Base URL is required for OpenAI-compatible models");
  if (!modelId) throw new Error("Model id is required for OpenAI-compatible models");
  const allowed = assertAllowedOpenAiCompatibleUrl(baseUrl, policy);
  const apiKey = input.apiKey?.trim();
  assertHttpsForKeyedOpenAiCompatibleUrl(
    allowed,
    apiKey,
    Object.keys(input.headers ?? {}).length > 0,
  );
  const normalized = allowed.href;
  return apiKey ? { baseUrl: normalized, modelId, apiKey } : { baseUrl: normalized, modelId };
}

export type OpenAiCompatibleModelsResponse = {
  object?: string;
  data?: Array<{ id?: string; metadata?: { tags?: unknown } }>;
  models?: Array<
    GeminiListedModel & {
      id?: string;
      slug?: string;
      visibility?: string;
      supported_in_api?: boolean;
    }
  >;
  nextPageToken?: string;
  has_more?: boolean;
  last_id?: string | null;
};

/** Shared suffix: /models probe is optional when the user already knows a model id. */
const OPENAI_COMPAT_PROBE_HAND_FILL_HINT = "You can still Connect with an explicit model id.";

/** DeepInfra lists every model it hosts (image, speech, embedding, ...) and tags chat models. */
function isTaggedNonChatModel(entry: { id?: string; metadata?: { tags?: unknown } }): boolean {
  const tags = entry?.metadata?.tags;
  return Array.isArray(tags) && tags.length > 0 && !tags.includes("chat");
}

function probeModelIds(
  body: OpenAiCompatibleModelsResponse,
  opts: OpenAiCompatibleListOptions & {
    chatOnly: boolean;
    containsSecret: (name: string) => boolean;
  },
  details?: Record<string, ListedModelDetails>,
): string[] {
  const { maxModelIds } = modelsProbeLimits(opts.catalogProbe);
  const entries = Array.isArray(body?.data)
    ? body.data
    : Array.isArray(body?.models)
      ? body.models
      : null;
  if (!entries) {
    throw new ConnectionSetupError(
      `Model server response did not include a models list. ${OPENAI_COMPAT_PROBE_HAND_FILL_HINT}`,
    );
  }
  const ids: string[] = [];
  for (const entry of entries) {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (!id || (opts.chatOnly && isTaggedNonChatModel(entry))) continue;
    if (id.length > MAX_MODEL_ID_LENGTH || ids.length >= maxModelIds) {
      throw new ConnectionSetupError("Model server returned too many or overly long model ids");
    }
    ids.push(id);
    if (details || opts.onLabel) {
      const listed = listedModelDetails(entry, opts.containsSecret);
      if (listed.displayName) opts.onLabel?.(id, listed.displayName);
      // An empty entry distinguishes an unnamed model from one omitted by a partial list.
      if (details) details[id] = { ...details[id], ...listed };
    }
  }
  return ids;
}

export async function readBoundedJson(
  response: Response,
  opts?: { catalogProbe?: boolean },
): Promise<OpenAiCompatibleModelsResponse> {
  const { maxBytes } = modelsProbeLimits(opts?.catalogProbe);
  const declaredSize = Number(response.headers.get("content-length") ?? 0);
  if (declaredSize > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ConnectionSetupError(
      `Model server response is too large. ${OPENAI_COMPAT_PROBE_HAND_FILL_HINT}`,
    );
  }
  if (!response.body) {
    throw new ConnectionSetupError(
      `Model server returned an empty response. ${OPENAI_COMPAT_PROBE_HAND_FILL_HINT}`,
    );
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        throw new ConnectionSetupError(
          `Model server response is too large. ${OPENAI_COMPAT_PROBE_HAND_FILL_HINT}`,
        );
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  text += decoder.decode();
  try {
    return JSON.parse(text) as OpenAiCompatibleModelsResponse;
  } catch {
    throw new ConnectionSetupError(
      `Model server returned invalid JSON. ${OPENAI_COMPAT_PROBE_HAND_FILL_HINT}`,
    );
  }
}

/**
 * Hosted services whose model list answers without a key, by host: an authenticated endpoint on
 * the same host that refuses a missing or bad key.
 */
const KEY_CHECK_URLS: Record<string, string> = {
  "ollama.com": "https://ollama.com/api/balance",
  "api.deepinfra.com": "https://api.deepinfra.com/v1/me",
};

/** Some compatible servers expose their model list without authenticating. */
export async function verifyOpenAiCompatibleApiKey(
  input: { baseUrl: string; apiKey?: string; headers?: Record<string, string> },
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
): Promise<void> {
  const checkUrl = KEY_CHECK_URLS[new URL(input.baseUrl).hostname];
  if (!checkUrl) return;
  if (!input.apiKey?.trim()) throw new ConnectionSetupError(MODEL_KEY_REJECTED_ERROR);
  const safeFetch = createOpenAiCompatibleFetch(fetchImpl);
  let response: Response;
  try {
    response = await safeFetch(checkUrl, {
      headers: { Authorization: `Bearer ${input.apiKey.trim()}` },
      redirect: "error",
      signal: AbortSignal.any([
        AbortSignal.timeout(MODEL_CONNECT_TIMEOUT_MS),
        ...(signal ? [signal] : []),
      ]),
    });
  } catch {
    throw new ConnectionSetupError("Could not verify the API key. Try again.");
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 401 || response.status === 403) {
    throw new ConnectionSetupError(MODEL_KEY_REJECTED_ERROR);
  }
  if (!response.ok) throw new ConnectionSetupError("Could not verify the API key. Try again.");
}

const CONNECTION_REFUSED_MESSAGE = "Could not reach the model server. Check that it's running.";

/** undici keeps the refusal in `cause`, or in each address's error of a happy-eyeballs AggregateError. */
function connectionRefused(error: unknown, depth = 0): boolean {
  if (depth > 4 || !(error instanceof Error)) return false;
  if ((error as { code?: unknown }).code === "ECONNREFUSED") return true;
  if (
    error instanceof AggregateError &&
    error.errors.some((inner) => connectionRefused(inner, depth + 1))
  )
    return true;
  return connectionRefused(error.cause, depth + 1);
}

/**
 * fetch raises a TypeError when the request could not be made or the response was cut off. Only
 * one raised by the request or by reading its answer is the server's; any other is a fault.
 */
function overTransport<T>(call: Promise<T>): Promise<T> {
  return call.catch((error: unknown) => {
    if (!(error instanceof TypeError)) throw error;
    throw new ConnectionSetupError(
      connectionRefused(error) ? CONNECTION_REFUSED_MESSAGE : error.message,
      { cause: error },
    );
  });
}

type OpenAiCompatibleListInput = {
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  apiProtocol?: ModelApiProtocol;
  listedModels?: Record<string, ListedModelDetails>;
};
type OpenAiCompatibleListOptions = OpenAiCompatibleUrlPolicy & {
  catalogProbe?: boolean;
  onLabel?: (id: string, name: string) => void;
};

export async function probeOpenAiCompatibleModels(
  input: OpenAiCompatibleListInput,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
  opts?: OpenAiCompatibleListOptions,
): Promise<string[]> {
  return listOpenAiCompatibleModels(input, fetchImpl, signal, opts);
}

/**
 * What the server's model list says about each returned model. For a connection
 * being saved, whose key was already checked.
 */
export async function probeOpenAiCompatibleModelDetails(
  input: OpenAiCompatibleListInput,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
  opts?: OpenAiCompatibleListOptions,
): Promise<Record<string, ListedModelDetails>> {
  const details: Record<string, ListedModelDetails> = Object.create(null);
  await listOpenAiCompatibleModels(input, fetchImpl, signal, opts, details);
  // A later row or page can increase the context window for the same model.
  for (const model of Object.values(details)) {
    if (!modelOutputLeavesInputRoom(model.maxTokens, model.contextWindow)) delete model.maxTokens;
    // A model can reason internally without accepting any named effort.
    if (model.thinkingLevels?.length === 0) model.reasoning = false;
    else if (!model.reasoning) delete model.thinkingLevels;
  }
  return details;
}

async function listOpenAiCompatibleModels(
  input: OpenAiCompatibleListInput,
  fetchImpl?: typeof fetch,
  signal?: AbortSignal,
  opts?: OpenAiCompatibleListOptions,
  details?: Record<string, ListedModelDetails>,
): Promise<string[]> {
  const baseUrl = assertAllowedOpenAiCompatibleUrl(input.baseUrl, opts);
  const gemini = input.apiProtocol === "google-generative-ai";
  assertHttpsForKeyedOpenAiCompatibleUrl(
    baseUrl,
    input.apiKey,
    Object.keys(input.headers ?? {}).length > 0,
  );
  if (!details) await verifyOpenAiCompatibleApiKey(input, fetchImpl, signal);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  const merged = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    // Anthropic Messages authenticates with its own headers, not a Bearer token;
    // the version header is required even when the endpoint needs no key.
    if (input.apiProtocol === "anthropic-messages") {
      headers["anthropic-version"] = ANTHROPIC_MESSAGES_VERSION;
      if (input.apiKey?.trim()) headers["x-api-key"] = input.apiKey.trim();
    } else if (gemini) {
      if (input.apiKey?.trim()) headers["x-goog-api-key"] = input.apiKey.trim();
    } else if (input.apiKey?.trim()) {
      headers.Authorization = `Bearer ${input.apiKey.trim()}`;
    }
    const safeFetch = createOpenAiCompatibleFetch(fetchImpl, undefined, {
      ...opts,
      headers: input.headers,
    });
    const containsSecret = modelNameContainsSecret([
      input.apiKey?.trim() ?? "",
      headers.Authorization ?? "",
      ...Object.values(input.headers ?? {}),
    ]);
    const modelsUrl = new URL("models", `${gemini ? geminiBaseUrl(baseUrl.href) : baseUrl.href}/`);
    const ids: string[] = [];
    let rows = 0;
    const cursors = new Set<string>();
    const { maxModelIds } = modelsProbeLimits(opts?.catalogProbe);
    const readPage = async () => {
      merged.throwIfAborted();
      const response = await overTransport(
        safeFetch(modelsUrl.href, { headers, redirect: "error", signal: merged }),
      );
      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel().catch(() => undefined);
        throw new ConnectionSetupError(
          `Model server redirects are not allowed. ${OPENAI_COMPAT_PROBE_HAND_FILL_HINT}`,
        );
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new ConnectionSetupError(
          `Model server returned ${response.status}. ${OPENAI_COMPAT_PROBE_HAND_FILL_HINT}`,
        );
      }
      return overTransport(readBoundedJson(response, opts));
    };
    while (true) {
      const body = await readPage();
      const pageIds = probeModelIds(
        gemini ? geminiModelsPage(body?.models, containsSecret) : body,
        { ...opts, containsSecret, chatOnly: baseUrl.hostname === "api.deepinfra.com" },
        details,
      );
      // A whole Gemini page can be non-generative. Count it toward the limit and keep going.
      const pageSize = gemini ? (body.models?.length ?? 0) : pageIds.length;
      rows += pageSize;
      if (rows > maxModelIds) {
        throw new ConnectionSetupError("Model server returned too many or overly long model ids");
      }
      ids.push(...pageIds);
      // Some Responses servers expose capabilities only on a versioned list. Never probe it while typing.
      if (
        details &&
        input.apiProtocol === "responses" &&
        !opts?.catalogProbe &&
        Array.isArray(body.data) &&
        Object.values(details).some(
          (model) =>
            !model.contextWindow ||
            model.images === undefined ||
            (model.reasoning !== false && !model.thinkingLevels?.length),
        )
      ) {
        modelsUrl.searchParams.set("client_version", CODEX_CLIENT_VERSION);
        const extra = await bestEffort("read versioned model capabilities", readPage(), merged);
        signal?.throwIfAborted();
        if (Array.isArray(extra?.models) && extra.models.length <= maxModelIds) {
          for (const entry of extra.models) {
            if (entry?.visibility !== "list" || entry.supported_in_api !== true) continue;
            const slug = entry.slug;
            if (typeof slug !== "string" || !Object.hasOwn(details, slug)) continue;
            details[slug] = withModelDefaults(
              listedModelDetails(entry, containsSecret),
              details[slug]!,
            );
          }
        } else if (extra === undefined && input.listedModels) {
          for (const [id, model] of Object.entries(details)) {
            details[id] = withModelDefaults(input.listedModels[id], model);
          }
        }
      }
      if (
        gemini
          ? !body.nextPageToken
          : input.apiProtocol !== "anthropic-messages" || body.has_more !== true
      )
        return ids;
      const cursor = gemini ? body.nextPageToken : body.last_id;
      if (
        typeof cursor !== "string" ||
        !cursor.trim() ||
        cursor.length > MAX_MODEL_ID_LENGTH ||
        cursors.has(cursor) ||
        !pageSize
      ) {
        throw new ConnectionSetupError(
          `Model server returned invalid pagination. ${OPENAI_COMPAT_PROBE_HAND_FILL_HINT}`,
        );
      }
      if (rows >= maxModelIds) {
        throw new ConnectionSetupError("Model server returned too many or overly long model ids");
      }
      cursors.add(cursor);
      modelsUrl.searchParams.set(gemini ? "pageToken" : "after_id", cursor);
    }
  } catch (error) {
    if (isAbortError(error)) {
      // Caller-cancelled probes keep the original AbortError; the 5s probe budget gets a hint.
      if (signal?.aborted) throw error;
      throw new ConnectionSetupError(
        `Model server probe timed out. ${OPENAI_COMPAT_PROBE_HAND_FILL_HINT}`,
      );
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
