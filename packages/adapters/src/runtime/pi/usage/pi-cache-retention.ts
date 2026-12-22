import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { CacheCapabilities } from "@rakazo/adapter-kit";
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
