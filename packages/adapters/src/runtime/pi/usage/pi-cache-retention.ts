import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { CacheCapabilities } from "@rakazo/adapter-kit";
import { isRecord } from "@rakazo/core";
import { promptCacheDeclaredOff } from "../models/pi-local-provider-id.js";
import { cacheGateway } from "./pi-cache-observation.js";

export function usesAnthropicMarkers(model: Pick<Model<Api>, "api" | "compat">) {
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
  if (
    model.api !== "openai-completions" &&
    model.api !== "openai-responses" &&
    model.api !== "openai-codex-responses"
  )
    return 300_000;
  if (model.provider === "deepseek") return 60 * 60_000;
  if (model.provider === "openai-codex") return 30 * 60_000;
  if (model.provider === "openai") return 10 * 60_000;
  const gateway = cacheGateway(model);
  if (gateway) {
    const concentrate = gateway === "concentrate";
    // Concentrate accepts both bare slugs and upstream/model routes.
    const slug = model.id.slice(model.id.lastIndexOf("/") + 1);
    if (slug.startsWith("deepseek-") && (concentrate || model.id.startsWith("deepseek/")))
      return 30 * 60_000;
    if (slug.startsWith("gpt-") && (concentrate || model.id.startsWith("openai/")))
      return 10 * 60_000;
  }
  return 300_000;
}

/** Select 1h Anthropic retention for eligible routines without overriding explicit connection settings. */
export function effectivePiCacheRetention(
  model: Pick<Model<Api>, "api" | "compat">,
  requested: SimpleStreamOptions["cacheRetention"],
  preferLongAnthropicCache?: boolean,
): SimpleStreamOptions["cacheRetention"] {
  if (requested !== undefined) return requested;
  if (!preferLongAnthropicCache || !usesAnthropicMarkers(model)) return undefined;
  const compat = model.compat;
  const longRetention =
    compat && "supportsLongCacheRetention" in compat
      ? compat.supportsLongCacheRetention
      : undefined;
  return longRetention === false ? undefined : "long";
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
 * A later tool may return an image, or a non-replaying trigger (such as bot_message) may omit
 * the live prompt's timestamp wrapper on the next turn. Write the preceding history boundary now,
 * before the live prompt starts, using a spare Messages API breakpoint with the SDK's own TTL.
 */
export function markBeforePrompt(body: unknown) {
  if (!isRecord(body) || body.cache_control || !Array.isArray(body.messages)) return body;
  // Pi can append a system entry for the active reasoning effort.
  const index = body.messages.findLastIndex((m) => m.role !== "system");
  const prompt = body.messages[index];
  const reply = body.messages[index - 1];
  if (
    prompt?.role !== "user" ||
    (reply?.role !== "assistant" && reply?.role !== "user") ||
    !Array.isArray(prompt.content)
  )
    return body;
  const marker = prompt.content.at(-1)?.cache_control;
  if (
    marker?.type !== "ephemeral" ||
    prompt.content.some((b: unknown) => isRecord(b) && b.type === "tool_result")
  )
    return body;
  const used = countAnthropicMarkers(body);
  if (used >= 4) return body;
  if (typeof reply.content === "string") {
    if (!reply.content) return body;
    const marked = {
      ...reply,
      content: [{ type: "text", text: reply.content, cache_control: marker }],
    };
    return { ...body, messages: body.messages.with(index - 1, marked) };
  }
  if (!Array.isArray(reply.content)) return body;
  const last = reply.content.at(-1);
  if (last?.type !== "text" || last.cache_control) return body;
  const marked = {
    ...reply,
    content: [...reply.content.slice(0, -1), { ...last, cache_control: marker }],
  };
  return { ...body, messages: body.messages.with(index - 1, marked) };
}

function countBlockMarkers(parts: unknown): number {
  return Array.isArray(parts) ? parts.filter((b) => isRecord(b) && b.cache_control).length : 0;
}

function countAnthropicMarkers(body: Record<string, unknown>): number {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return (
    countBlockMarkers(body.tools) +
    countBlockMarkers(body.system) +
    messages.reduce<number>((n, m) => n + (isRecord(m) ? countBlockMarkers(m.content) : 0), 0)
  );
}

function splitMarkedSystemBlocks(
  blocks: unknown[],
  staticLength: number,
  spareMarker: boolean,
): unknown[] | undefined {
  const index = blocks.findLastIndex(
    (b) =>
      isRecord(b) &&
      b.type === "text" &&
      typeof b.text === "string" &&
      b.text.length > staticLength &&
      isRecord(b.cache_control) &&
      b.cache_control.type === "ephemeral",
  );
  if (index < 0) return undefined;
  const block = blocks[index] as { type: "text"; text: string; cache_control: unknown };
  const staticBlock = {
    type: "text",
    text: block.text.slice(0, staticLength),
    cache_control: block.cache_control,
  };
  const scopedBlock = {
    type: "text",
    text: block.text.slice(staticLength),
    ...(spareMarker ? { cache_control: block.cache_control } : {}),
  };
  return [...blocks.slice(0, index), staticBlock, scopedBlock, ...blocks.slice(index + 1)];
}

/**
 * Split the marked system prompt at the shared/per-bot boundary so Anthropic explicit-breakpoint
 * caches reuse the shared platform prefix across users and bots. Keeps total breakpoints <= 4:
 * the shared prefix always gets a marker, and the per-bot tail keeps a marker only when a spare
 * breakpoint remains (for example on a cold first turn where markBeforePrompt did not fire).
 */
export function markStaticSystemPrefix(body: unknown, staticLength: number | undefined): unknown {
  if (!staticLength || staticLength <= 0 || !isRecord(body) || body.cache_control) return body;
  const spareMarker = countAnthropicMarkers(body) < 4;
  if (Array.isArray(body.system)) {
    const system = splitMarkedSystemBlocks(body.system, staticLength, spareMarker);
    return system ? { ...body, system } : body;
  }
  if (Array.isArray(body.messages)) {
    const first = body.messages[0];
    if (isRecord(first) && first.role === "system" && Array.isArray(first.content)) {
      const content = splitMarkedSystemBlocks(first.content, staticLength, spareMarker);
      if (content) return { ...body, messages: body.messages.with(0, { ...first, content }) };
    }
  }
  return body;
}

/**
 * For auto-selected 1h routine caches, keep 1h TTL on opening turns (including per-bot system
 * instructions and prior routine history when all 4 Anthropic breakpoints are occupied on OAuth)
 * while downgrading mid-turn tool-result continuations to 5m. Tool results are never replayed on
 * the next routine run, so 5m preserves within-turn reuse without paying 1h write pricing.
 * Anthropic allows mixed TTLs when longer-TTL breakpoints precede shorter-TTL breakpoints.
 */
export function downgradeTrailingLongCacheTtl(body: unknown): unknown {
  if (!isRecord(body) || body.cache_control || !Array.isArray(body.messages)) return body;
  const index = body.messages.findLastIndex(
    (m) => isRecord(m) && m.role !== "system" && m.role !== "developer",
  );
  if (index < 0) return body;
  const last = body.messages[index];
  if (!isRecord(last) || !Array.isArray(last.content)) return body;
  const isToolResult =
    last.role === "tool" ||
    last.content.some((block) => isRecord(block) && block.type === "tool_result");
  if (!isToolResult) return body;
  let changed = false;
  const content = last.content.map((block) => {
    if (
      !isRecord(block) ||
      !isRecord(block.cache_control) ||
      block.cache_control.type !== "ephemeral" ||
      block.cache_control.ttl !== "1h"
    )
      return block;
    changed = true;
    const { ttl: _ttl, ...rest } = block.cache_control;
    return { ...block, cache_control: rest };
  });
  if (!changed) return body;
  return { ...body, messages: body.messages.with(index, { ...last, content }) };
}
