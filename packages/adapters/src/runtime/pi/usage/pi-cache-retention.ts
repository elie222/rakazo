import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { CacheCapabilities } from "@rakazo/adapter-kit";
import { isRecord } from "@rakazo/core";
import {
  compatibleEndpointPreset,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "../../../models/endpoints/openai-compatible-url.js";
import { promptCacheDeclaredOff } from "../models/pi-local-provider-id.js";

function usesAnthropicMarkers(model: Pick<Model<Api>, "api" | "compat">) {
  const compat = model.compat;
  return (
    model.api === "anthropic-messages" ||
    (model.api === "openai-completions" &&
      compat &&
      "cacheControlFormat" in compat &&
      compat.cacheControlFormat === "anthropic")
  );
}

/** Timing advice only. A longer prediction never selects a more expensive write mode. */
export function turnRetentionMs(model: Model<Api>, caps?: CacheCapabilities) {
  if (caps?.retentionMode === "none" || promptCacheDeclaredOff(model.provider)) return 0;
  if (caps?.retentionMs !== undefined) return caps.retentionMs;
  if (usesAnthropicMarkers(model)) return (caps?.retentionMode === "long" ? 60 : 5) * 60_000;
  const compat = model.compat;
  if (
    model.api === "openai-responses" &&
    compat &&
    "supportsExplicitPromptCacheMode" in compat &&
    compat.supportsExplicitPromptCacheMode
  )
    return 30 * 60_000;
  return undefined;
}

/** Used only for saved prefixes after the endpoint has reported cache activity.
 * A gateway can switch upstreams, so don't assume the direct endpoint's lifetime.
 * These estimates never select a provider write mode.
 */
export function observedCacheWindowMs(model: Model<Api>) {
  if (model.api !== "openai-completions" && model.api !== "openai-responses") return 300_000;
  if (model.provider === "deepseek") return 60 * 60_000;
  if (model.provider === "openai") return 10 * 60_000;
  const concentrate =
    model.provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
    compatibleEndpointPreset(model.baseUrl)?.id === "concentrate";
  if (model.provider === "openrouter" || concentrate) {
    // Concentrate accepts both bare slugs and upstream/model routes.
    const slug = model.id.slice(model.id.lastIndexOf("/") + 1);
    if (slug.startsWith("deepseek-") && (concentrate || model.id.startsWith("deepseek/")))
      return 30 * 60_000;
    if (slug.startsWith("gpt-") && (concentrate || model.id.startsWith("openai/")))
      return 10 * 60_000;
  }
  return 300_000;
}

/** Validate the installed adapter's protocol seam, never infer capabilities from a model name.
 * Retention is a request preference; it cannot promise cache reuse or provider billing behavior.
 * Omitted modes use the audited short default; connection controls override SDK environment defaults.
 */
export function resolvePiCacheRetention(
  model: Pick<Model<Api>, "api" | "compat">,
  requested: SimpleStreamOptions["cacheRetention"],
): SimpleStreamOptions["cacheRetention"] {
  if (requested === undefined)
    return ["openai-responses", "openai-completions", "anthropic-messages"].includes(model.api)
      ? "short"
      : undefined;
  const compat = model.compat;
  const explicitMode =
    compat && "supportsExplicitPromptCacheMode" in compat
      ? compat.supportsExplicitPromptCacheMode
      : undefined;
  const longRetention =
    compat && "supportsLongCacheRetention" in compat
      ? compat.supportsLongCacheRetention
      : undefined;
  if (model.api === "openai-responses") {
    if (requested === "short") return requested;
    if (requested === "none" && explicitMode === true) return requested;
    if (requested === "long" && longRetention === true) return requested;
  } else if (usesAnthropicMarkers(model)) {
    // Audited Anthropic marker controls omit markers for none and request ttl:1h for long.
    if (requested !== "long" || longRetention !== false) return requested;
  } else if (model.api === "openai-completions") {
    if (requested === "short") return requested;
    // Chat Completions cannot emit the newer explicit-mode/30m Responses protocol.
    if (requested === "long" && longRetention === true && explicitMode !== true) return requested;
  }
  throw new Error(
    "Unsupported prompt-cache retention mode. Omit retentionMode to use cache timing predictions only.",
  );
}

/** Only an explicit audited Anthropic long marker requests one-hour cache writes. */
export function requestedPiCacheWriteRetention(
  model: Pick<Model<Api>, "api" | "compat">,
  requested: SimpleStreamOptions["cacheRetention"],
): "1h" | undefined {
  return requested === "long" && usesAnthropicMarkers(model) ? "1h" : undefined;
}

/**
 * A later tool may return an image, forcing the live turn to be rebuilt on
 * replay. Write the preceding reply boundary now, before that turn starts.
 * Spend a spare Messages API breakpoint there, using the SDK's own TTL.
 */
export function markBeforePrompt(body: unknown) {
  if (!isRecord(body) || body.cache_control || !Array.isArray(body.messages)) return body;
  // Pi can append a system entry for the active reasoning effort.
  const index = body.messages.findLastIndex((m) => m.role !== "system");
  const prompt = body.messages[index];
  const reply = body.messages[index - 1];
  if (
    prompt?.role !== "user" ||
    reply?.role !== "assistant" ||
    !Array.isArray(prompt.content) ||
    !Array.isArray(reply.content)
  )
    return body;
  const marker = prompt.content.at(-1)?.cache_control;
  const last = reply.content.at(-1);
  if (
    marker?.type !== "ephemeral" ||
    last?.type !== "text" ||
    last.cache_control ||
    prompt.content.some((b: unknown) => isRecord(b) && b.type === "tool_result")
  )
    return body;
  const count = (parts: unknown) =>
    Array.isArray(parts) ? parts.filter((b) => b?.cache_control).length : 0;
  const used =
    count(body.tools) +
    count(body.system) +
    body.messages.reduce((n, m) => n + count(m.content), 0);
  if (used >= 4) return body;
  const marked = {
    ...reply,
    content: [...reply.content.slice(0, -1), { ...last, cache_control: marker }],
  };
  return { ...body, messages: body.messages.with(index - 1, marked) };
}
