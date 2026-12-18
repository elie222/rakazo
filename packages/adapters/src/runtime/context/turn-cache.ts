import { createHash } from "node:crypto";
import type { Api, Context, Message, Model } from "@earendil-works/pi-ai";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import { z } from "zod";
import { turnRetentionMs } from "../pi/usage/pi-cache-retention.js";
import {
  normalizedImageLimit,
  pruneStalePageStateContext,
  shortenResult,
} from "./context-pruning.js";
import type { ContextSelectionOptions } from "./context-selection.js";
import type { Prepared } from "./runtime-context.js";

// Only a hint, carried with the encrypted reply so a different worker can verify its
// own authorized history. No cached text, credentials or provider session is restored.
export const TurnCacheSchema = z.object({
  startedAt: z.number().int().nonnegative(),
  count: z.number().int().positive(),
  digest: z.string().length(64),
  shortened: z.array(z.number().int().nonnegative()),
});
export type TurnCache = z.infer<typeof TurnCacheSchema>;
export const turnCache = Symbol("turnCache");
type CachedReply = Message & { [turnCache]?: TurnCache };

export function turnDigest(
  config: AgentRunModel,
  model: Model<Api>,
  head: string,
  messages: readonly Message[],
  hash: (message: Message) => string,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        config.connectionId,
        model.provider,
        model.api,
        model.id,
        model.baseUrl,
        config.thinkingLevel,
        config.cacheCapabilities?.retentionMode,
        head,
        messages.map(hash),
      ]),
    )
    .digest("hex");
}

/** A rebuild breaks the cached prefix, so it must drop at least this much stale content (estimated). */
export const REBUILD_MIN_SAVED_TOKENS = 16_384;
/**
 * Images a run may carry beyond what a rebuild keeps before rebuilding pays off anyway. Cache
 * reads alone would allow more, but stale screenshots still add latency and, on some providers,
 * count toward rate limits.
 */
export const REBUILD_MAX_STALE_IMAGES = 8;
/** A rebuild forced by the model's window leaves this share of it free for the next calls. */
export const REBUILD_HEADROOM = 0.25;
/** Stale tokens that justify a rebuild when the provider's prompt cache is declared off. */
export const UNCACHED_REBUILD_MIN_SAVED_TOKENS = 3_000;
export interface Size {
  tokens: number;
  images: number;
}
/**
 * Whether dropping an appended transcript's stale content is worth breaking the cache. A rebuild
 * writes what follows its first changed message to the cache once (`rewrittenTokens`: the system
 * prompt, tools and messages before it are still cached); stale content is read again on every
 * call. With cache writes at about 1.25 and reads at about 0.1 times the input price, rebuilding
 * every k calls costs least once stale content reaches about 5 × √(rewritten size × growth per
 * call), so a run that adds a lot per call rebuilds rarely. `appends` counts calls appended since
 * the transcript was last rebuilt at `rebuiltTokens`. Without a prompt cache nothing is lost by
 * rewriting the prefix, so a rebuild pays off as soon as enough stale content has built up.
 */
export function rebuildPaysOff(
  kept: Size,
  fresh: Size,
  rewrittenTokens: number,
  rebuiltTokens: number,
  appends: number,
  cacheOff = false,
): boolean {
  const stale = kept.tokens - fresh.tokens;
  const growth = (kept.tokens - rebuiltTokens) / (appends + 1);
  if (cacheOff && stale >= UNCACHED_REBUILD_MIN_SAVED_TOKENS) return true;
  return (
    (stale >= REBUILD_MIN_SAVED_TOKENS && stale * stale >= 25 * rewrittenTokens * growth) ||
    kept.images - fresh.images >= REBUILD_MAX_STALE_IMAGES
  );
}

// Reconstruct only from this run's authorized messages. A changed tool, instruction,
// redaction, history boundary or route invalidates the hint across workers.
export function warmHistory(
  ctx: Context,
  model: Model<Api>,
  built: Prepared,
  {
    config,
    head,
    available,
    hash,
    measure,
    recoveryNotice,
    firstChange,
  }: {
    config: AgentRunModel;
    head: string;
    available: number;
    hash(message: Message): string;
    measure(ctx: Context, messages: Message[]): Size;
    recoveryNotice: ContextSelectionOptions["toolResultRecoveryNotice"];
    firstChange(before: Message[], after: Message[]): number;
  },
): Prepared | undefined {
  const end = ctx.messages.findLastIndex((message) => message.role === "assistant");
  const prior = (ctx.messages[end] as CachedReply | undefined)?.[turnCache];
  if (!prior || prior.count > end) return;
  if (built.cacheRequest.startedAt === undefined) return;
  const age = built.cacheRequest.startedAt - prior.startedAt;
  // For unknown protocols only a measured read creates a hint. Limit speculation to
  // a short follow-up, without advertising a provider retention guarantee.
  const retention = turnRetentionMs(model, config.cacheCapabilities) ?? 300_000;
  if (age < 0 || age >= retention) return;
  const start = end - prior.count;
  // A cache hit must never bring superseded page text into a new turn.
  // Selection keeps system messages even when older exchanges fall out of the window.
  // Drop only conversation messages so shortened indexes and the digest still line up.
  let remaining = start;
  const messages = pruneStalePageStateContext(ctx.messages).filter((message, index) => {
    if (!remaining || index >= end || message.role === "system") return true;
    remaining--;
    return false;
  });
  if (remaining) return built;
  for (const index of prior.shortened) {
    const result = messages[index];
    if (index >= prior.count || result?.role !== "toolResult") return;
    messages[index] = shortenResult(result, recoveryNotice);
  }
  if (turnDigest(config, model, head, messages.slice(0, prior.count), hash) !== prior.digest)
    return;
  const fresh = built.context.messages;
  if (messages.length === fresh.length && messages.every((message, i) => message === fresh[i]))
    return { ...built, reusedTurn: true };
  // Retaining a prefix must not displace a summary, new evidence or newly selected history.
  const kept = new Set(messages);
  const source = new Set(ctx.messages);
  const results = new Set(messages.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : [])));
  for (const message of fresh) {
    if (kept.has(message)) continue;
    if (message.role !== "toolResult" || source.has(message) || !results.has(message.toolCallId))
      return;
  }
  const size = measure(ctx, messages);
  const limit = normalizedImageLimit(config.maxImagesPerPrompt);
  if (size.tokens > available || (limit !== undefined && size.images > limit)) return;
  const change = firstChange(messages, fresh);
  // The new user turn and last answer must be written either way.
  const appendedTokens = size.tokens - measure(ctx, messages.slice(0, prior.count)).tokens;
  const rewritten =
    built.decision.estimatedInputTokens -
    appendedTokens -
    measure(ctx, fresh.slice(0, change)).tokens;
  const stale = size.tokens - built.decision.estimatedInputTokens;
  const caps = config.cacheCapabilities;
  const read = caps?.readCostPerMillion ?? model.cost?.cacheRead;
  const write =
    caps?.writeCostPerMillion ??
    (model.cost?.cacheWrite || caps?.inputCostPerMillion || model.cost?.input);
  if (stale > 0 && write > 0 && read > 0 && stale * read >= rewritten * (write - read)) return;
  // Bound the cost on subsequent calls too. Do not carry another entire
  // rewritten suffix in stale data just to save one write.
  if (stale >= REBUILD_MIN_SAVED_TOKENS && stale >= rewritten) return;
  return {
    reusedTurn: true,
    context: { ...ctx, messages },
    cacheRequest: built.cacheRequest,
    decision: {
      ...built.decision,
      predictedCache: "likely-warm",
      estimatedInputTokens: size.tokens,
      droppedMessages: start,
      truncatedToolResults: prior.shortened.length,
    },
  };
}
