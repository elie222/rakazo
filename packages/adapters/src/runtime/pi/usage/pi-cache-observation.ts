import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentUsage } from "@rakazo/adapter-kit";
import { z } from "zod";
import {
  compatibleEndpointPreset,
  OPENAI_COMPATIBLE_PROVIDER_ID,
} from "../../../models/endpoints/openai-compatible-url.js";

// Only public, bounded labels may survive a stream or enter a transcript.
export const UpstreamSchema = z.enum([
  "relace",
  "deepinfra",
  "fireworks",
  "openai",
  "anthropic",
  "google",
  "vertex",
  "azure",
  "azure-fw",
  "alibaba",
  "novita",
  "modal",
  "runanywhere",
  "runware",
  "wafer",
  "bedrock",
  "deepseek",
  "together",
  "groq",
]);
export type Upstream = z.infer<typeof UpstreamSchema>;

export function cacheGateway(model: Model<Api>) {
  if (model.provider === "openrouter") return "openrouter";
  if (
    model.provider === OPENAI_COMPATIBLE_PROVIDER_ID &&
    compatibleEndpointPreset(model.baseUrl)?.id === "concentrate"
  )
    return "concentrate";
}

export function reportedUpstream(
  gateway: ReturnType<typeof cacheGateway>,
  event: {
    provider?: unknown;
    model?: unknown;
    response?: { model?: unknown; provider?: unknown };
  },
): Upstream | undefined {
  if (!gateway) return;
  const model = event.response?.model ?? event.model;
  const label =
    gateway === "openrouter"
      ? (event.provider ?? event.response?.provider)
      : typeof model === "string" && model.includes("/")
        ? model.split("/", 1)[0]
        : undefined;
  if (typeof label !== "string" || label.length > 32) return;
  const key = label.toLowerCase();
  if (key === "fireworks ai") return "fireworks";
  if (key === "google vertex") return "vertex";
  return Object.hasOwn(UpstreamSchema.enum, key) ? UpstreamSchema.enum[key as Upstream] : undefined;
}

export function cacheObservation(
  model: Model<Api>,
  usage: AgentUsage,
  previousTotal?: number,
  previousUpstream?: Upstream,
  upstream?: Upstream,
) {
  const { inputTokens: input, cacheReadTokens: read, cacheWriteTokens: write } = usage;
  const total = input != null && read != null ? input + read + (write ?? 0) : undefined;
  // At most the smaller prompt can overlap. Even a perfect prefix match may
  // leave a tail uncached because providers round down to whole blocks.
  const overlapLimit = total && previousTotal ? Math.min(total, previousTotal) : undefined;
  const covered = overlapLimit && read != null ? Math.min(read, overlapLimit) : undefined;
  const slug = model.id.slice(model.id.lastIndexOf("/") + 1).toLowerCase();
  return {
    gateway: cacheGateway(model),
    modelFamily: slug.startsWith("deepseek-")
      ? "deepseek"
      : slug.startsWith("gpt-")
        ? "gpt"
        : slug.startsWith("claude-")
          ? "claude"
          : "other",
    upstream,
    previousUpstream,
    upstreamChanged: upstream && previousUpstream ? upstream !== previousUpstream : undefined,
    reuse:
      read == null
        ? "unknown"
        : read === 0
          ? "miss"
          : covered == null
            ? "read"
            : covered === overlapLimit
              ? "full"
              : "partial",
    promptUsage: {
      previousTotal,
      total,
      uncached: input,
      read,
      write,
      overlapLimit,
      overlapReadPct:
        covered != null && overlapLimit ? Math.floor((100 * covered) / overlapLimit) : undefined,
    },
  };
}
