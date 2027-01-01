import { createHash } from "node:crypto";
import type { Api, Context, Message, Model } from "@earendil-works/pi-ai";
import type { AgentRunModel, AgentRunRequest, AgentUsage } from "@rakazo/adapter-kit";
import { z } from "zod";
import type { Upstream } from "../pi/usage/pi-cache-observation.js";
import { UpstreamSchema } from "../pi/usage/pi-cache-observation.js";
import { observedCacheWindowMs, turnRetentionMs } from "../pi/usage/pi-cache-retention.js";
import { withoutSignedThinking, withoutThinkingFrom } from "../thinking-signatures.js";
import {
  normalizedImageLimit,
  pruneForRebuild,
  pruneStalePageStateContext,
  shortenResult,
} from "./context-pruning.js";
import type { ContextSelectionOptions } from "./context-selection.js";
import type { Prepared } from "./runtime-context.js";
import { RECALLED_MEMORY_LEAD } from "./runtime-context.prompt.js";

// Only a hint, carried with the encrypted reply so a different worker can verify its
// own authorized history. No cached text, credentials or provider session is restored.
export const TurnCacheSchema = z.object({
  startedAt: z.number().int().nonnegative(),
  count: z.number().int().positive(),
  digest: z.string().length(64),
  diagnostics: z
    .object({
      route: z.string().length(64),
      system: z.string().length(64),
      sections: z.record(z.string(), z.string().length(64)).optional(),
      tools: z.string().length(64),
      messageDigests: z.array(z.string()).optional(),
      history: z.string().length(64),
      latest: z
        .object({
          count: z.number().int().positive(),
          digest: z.string().length(64),
          prefix: z.string().length(64).optional(),
        })
        .optional(),
      upstream: UpstreamSchema.optional().catch(undefined),
      inputTokens: z.number().nonnegative().optional(),
    })
    .optional()
    .catch(undefined),
  stripped: z.array(z.number().int().nonnegative()).optional(),
  shortened: z.array(z.number().int().nonnegative()),
  /** Estimated minus reported tokens of these messages, for a model with its own trim point. */
  overestimate: z.number().optional().catch(undefined),
  /** When true, the message carrying this hint is the last message inside `count`, not after it. */
  inclusive: z.boolean().optional(),
});
export type TurnCache = z.infer<typeof TurnCacheSchema>;
export const turnCache = Symbol("turnCache");
export const turnCacheMiss = Symbol("turnCacheMiss");
export type TurnCacheMiss = "unreadable" | "tool-unavailable" | "history-gap" | "not-stored";
type CachedReply = Message & { [turnCache]?: TurnCache; [turnCacheMiss]?: TurnCacheMiss };

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function route(config: AgentRunModel, model: Model<Api>) {
  return [
    config.connectionId,
    model.provider,
    model.api,
    model.id,
    model.baseUrl,
    config.thinkingLevel,
    config.cacheCapabilities?.retentionMode,
  ];
}

// Component digests stay inside the encrypted transcript. Only comparisons leave it.
function turnComponents(
  config: AgentRunModel,
  model: Model<Api>,
  ctx: Pick<Context, "systemPrompt" | "tools" | "messages">,
  hashes: string[],
) {
  return {
    route: digest(route(config, model)),
    // Pi can carry instructions as system messages instead of a separate systemPrompt.
    system: digest([
      ctx.systemPrompt ?? "",
      hashes.filter((_, i) => ctx.messages[i]?.role === "system"),
    ]),
    tools: digest(ctx.tools ?? []),
    history: digest(hashes.filter((_, i) => ctx.messages[i]?.role !== "system")),
  };
}

export function turnDigest(
  config: AgentRunModel,
  model: Model<Api>,
  head: string,
  hashes: string[],
) {
  return digest([...route(config, model), head, hashes]);
}

export interface TurnDiagnostic {
  reason:
    | "checkpoint"
    | "routine"
    | "strategy"
    | "no-assistant"
    | "no-hint"
    | "history-boundary"
    | "no-clock"
    | "disabled"
    | "clock-skew"
    | "expired"
    | "shortening"
    | "digest"
    | "selection"
    | "budget"
    | "cost"
    | "superseded-context"
    | "stale"
    | "matched"
    | "partial"
    | "retained";
  resumed?: boolean;
  firstChangedMessage?: number;
  retentionMs?: number;
  earlierReply?: boolean;
  historyPrefix?: boolean;
  latestHint?: TurnCacheMiss | "absent" | "route" | "system" | "tools" | "expired" | "clock-skew";
  hintMiss?: TurnCacheMiss;
  ageMs?: number;
  previousInputTokens?: number;
  previousUpstream?: Upstream;
  routeChanged?: boolean;
  systemChanged?: boolean;
  changedSections?: string[];
  toolsChanged?: boolean;
  historyChanged?: boolean;
  latestTurnChanged?: boolean;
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
export function hasStaleImages(kept: Size, fresh: Size): boolean {
  return kept.images - fresh.images >= REBUILD_MAX_STALE_IMAGES;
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
    hasStaleImages(kept, fresh)
  );
}

/**
 * How much an estimate exceeds the prompt size the provider reports, or undefined when the report
 * is missing or so far off that it must be a partial count.
 */
export function measuredOverestimate(estimatedTokens: number, usage: AgentUsage) {
  // Totals count the whole prompt even when the provider does not itemize its cached part.
  if (usage.totalTokens == null || usage.outputTokens == null) return;
  const reported = usage.totalTokens - usage.outputTokens;
  if (reported < estimatedTokens * 0.5 || reported > estimatedTokens * 1.5) return;
  return estimatedTokens - reported;
}

/** The last stored message before the live prompt, shared with transcript capture. */
export function lastHistoryIndex(messages: readonly Message[]) {
  return messages.findLastIndex((m) =>
    Boolean((m as Message & { rakazoMessageId?: string }).rakazoMessageId),
  );
}

export function containsImage(message: Message) {
  return Array.isArray(message.content) && message.content.some((part) => part.type === "image");
}

export interface LastCacheRequest {
  model: Model<Api>;
  startedAt: number;
  inputTokens?: number;
  overestimate?: number;
  upstream?: Upstream;
}

export function makeTurnCache(
  request: AgentRunRequest,
  lastRequest: LastCacheRequest,
  sent: Context & { head: string },
  hash: (message: Message) => string,
  shortenedResults: Iterable<Message>,
): TurnCache {
  const config = request.model;
  const shortened = new Set(shortenedResults);
  const lastHistory = lastHistoryIndex(sent.messages);
  // Image turns replay from current authorized media, never from a saved transcript.
  const messages =
    lastHistory >= 0 && sent.messages.some((m, i) => i > lastHistory && containsImage(m))
      ? sent.messages.slice(0, lastHistory + 1)
      : sent.messages;
  // These edits can precede a checkpoint. The original worker's object identities
  // do not survive the round trip, but the message tags do.
  const stripped = messages.flatMap((message, i) =>
    "rakazoRemovedThinking" in message ? [i] : [],
  );
  const hashes = messages.map(hash);
  const latest = hashes.filter((_, i) => i > lastHistory && sent.messages[i]?.role !== "system");
  const prefix =
    !latest.length || lastHistory < 0
      ? undefined
      : turnDigest(config, lastRequest.model, sent.head, hashes.slice(0, lastHistory + 1));
  return {
    startedAt: lastRequest.startedAt,
    // Measured on the whole transcript, so it says nothing about a part of it.
    overestimate: messages === sent.messages ? lastRequest.overestimate : undefined,
    count: messages.length,
    digest: turnDigest(config, lastRequest.model, sent.head, hashes),
    diagnostics: {
      ...turnComponents(config, lastRequest.model, sent, hashes),
      // Bounded diagnostics only. Authorization always uses the full digest.
      messageDigests: hashes.slice(0, 256).map((value) => value.slice(0, 12)),
      sections: request.turnCheckpoint ? undefined : request.instructionDigests,
      latest: latest.length ? { count: latest.length, digest: digest(latest), prefix } : undefined,
      inputTokens: lastRequest.inputTokens,
      upstream: lastRequest.upstream,
    },
    ...(stripped.length ? { stripped } : {}),
    shortened: messages.flatMap((message, i) =>
      shortened.has(message) || "rakazoShortened" in message ? [i] : [],
    ),
  };
}

export const COMPACTED_LEAD = "Rakazo-owned compacted context through message sequence ";

export function turnHistorySignals(history: AgentRunRequest["history"]) {
  const notes = history.filter((m) => !m.id && m.role === "user");
  return {
    hasTranscript: Boolean(history.findLast((m) => m.role === "assistant")?.transcript),
    hasRecall: notes.some((m) => m.content.startsWith(`${RECALLED_MEMORY_LEAD} `)),
    hasSummary: notes.some((m) => m.content.startsWith(COMPACTED_LEAD)),
  };
}

// Compare with the latest reply even when we try an older matching prefix.
// Report only section names supplied by the current request builder.
function changedInstructions(reply: CachedReply, request: AgentRunRequest, system: string) {
  const old = reply[turnCache]?.diagnostics;
  const current = request.instructionDigests;
  if (!old?.sections || old.system === system || !current) return;
  return Object.keys(current).filter((key) => current[key] !== old.sections?.[key]);
}

// Reconstruct only from this run's authorized messages. A changed tool, instruction,
// redaction, history boundary or route invalidates the hint across workers.
export function warmHistory(
  request: AgentRunRequest,
  ctx: Context,
  model: Model<Api>,
  built: Prepared,
  {
    checkpointProof,
    head,
    available,
    hash,
    measure,
    recoveryNotice,
    firstChange,
  }: {
    checkpointProof?: Pick<TurnCache, "count" | "digest" | "startedAt" | "overestimate">;
    head: string;
    available: number;
    hash(message: Message): string;
    measure(ctx: Context, messages: Message[]): Size;
    recoveryNotice: ContextSelectionOptions["toolResultRecoveryNotice"];
    firstChange(before: Message[], after: Message[]): number;
  },
): Prepared | TurnDiagnostic {
  const resumed =
    request.turnCheckpoint && checkpointProof
      ? TurnCacheSchema.safeParse({
          count: checkpointProof.count,
          digest: checkpointProof.digest,
          startedAt: checkpointProof.startedAt,
          overestimate: checkpointProof.overestimate,
          shortened: [],
        }).data
      : undefined;
  if (request.turnCheckpoint && !resumed) return { reason: "checkpoint" };
  if (request.recentRoutineHistory) return { reason: "routine" };
  const { strategy } = built.decision;
  if (strategy !== "retrieval" && strategy !== "cache-aware") return { reason: "strategy" };
  const config = request.model;
  const last = ctx.messages.findLastIndex(
    (message) => message.role === "assistant" || Boolean((message as CachedReply)[turnCache]),
  );
  if (last < 0) return { reason: "no-assistant" };
  // Delivery receipts have no hint and a peer can use different instructions.
  // Choose one candidate, then verify the whole prefix against authorized history.
  const system = ctx.messages.filter((message) => message.role === "system");
  const current = turnComponents(config, model, { ...ctx, messages: system }, system.map(hash));
  const now = built.cacheRequest.startedAt;
  // Unknown protocols only create hints after measured reuse or writes.
  const declared = turnRetentionMs(model, config.cacheCapabilities);
  // A model with its own trim point keeps the transcript until then, however old the cache is.
  const custom = config.contextTrimPercent !== undefined;
  const retention = custom ? Infinity : (declared ?? observedCacheWindowMs(model));
  let latestHint: TurnDiagnostic["latestHint"];
  let rejectedHint: { reason: "route" | "system" | "tools"; message: CachedReply } | undefined;
  let candidate: number | undefined;
  let fallback: number | undefined;
  // A slow request can finish last even though its cache has already expired.
  for (let i = last; !resumed && i >= 0; i--) {
    const message = ctx.messages[i] as CachedReply;
    const hint = message[turnCache];
    if (message.role !== "assistant" && !hint) continue;
    const old = hint?.diagnostics;
    if (!hint) latestHint ??= message[turnCacheMiss] ?? "absent";
    else if (old && old.route !== current.route) {
      latestHint ??= "route";
      rejectedHint ??= { reason: "route", message };
    } else if (old && old.system !== current.system) {
      latestHint ??= "system";
      rejectedHint ??= { reason: "system", message };
    } else if (old && old.tools !== current.tools) {
      latestHint ??= "tools";
      rejectedHint ??= { reason: "tools", message };
    } else {
      fallback ??= i;
      if (now !== undefined && hint.startedAt > now) latestHint ??= "clock-skew";
      else if (now !== undefined && now - hint.startedAt >= retention) latestHint ??= "expired";
      else {
        candidate = i;
        break;
      }
    }
  }
  // Prefix-only records attach to the prompt before omitted media or tool activity.
  let latest = last;
  if (!resumed && !(ctx.messages[last] as CachedReply)[turnCache]) {
    for (let i = last - 1; i >= 0; i--) {
      const entry = ctx.messages[i] as CachedReply;
      if (entry.role === "assistant") break;
      if (entry.role === "user") {
        if (entry[turnCache]) latest = i;
        break;
      }
    }
  }
  // A checkpoint already carries the sent messages, including any shortening.
  // Verify them in place and never substitute an older turn on mismatch.
  const end = resumed?.count ?? candidate ?? fallback ?? latest;
  if (end > ctx.messages.length) return { reason: "history-boundary", resumed: true };
  const reply = ctx.messages[end] as CachedReply;
  const prior = resumed ?? reply[turnCache];
  if (!prior) {
    return {
      reason: "no-hint",
      hintMiss: reply[turnCacheMiss],
      ...(rejectedHint
        ? {
            latestHint: rejectedHint.reason,
            changedSections: changedInstructions(rejectedHint.message, request, current.system),
          }
        : {}),
    };
  }
  if (now === undefined) return { reason: "no-clock" };
  const age = now - prior.startedAt;
  const stats = {
    retentionMs: custom ? undefined : retention,
    ...(resumed
      ? { resumed: true }
      : reply.role === "user"
        ? { historyPrefix: true }
        : end !== last && { earlierReply: true, latestHint }),
    changedSections: resumed
      ? undefined
      : changedInstructions(ctx.messages[latest] as CachedReply, request, current.system),
    ageMs: age,
    previousInputTokens: prior.diagnostics?.inputTokens,
    previousUpstream: prior.diagnostics?.upstream,
  };
  if (age < 0) return { ...stats, reason: "clock-skew" };
  if (!retention) return { ...stats, reason: "disabled" };
  if (age >= retention) return { ...stats, reason: "expired" };
  const prefixEnd = prior.inclusive ? end + 1 : end;
  if (prior.count > prefixEnd) return { ...stats, reason: "history-boundary" };
  const start = prefixEnd - prior.count;
  // A cache hit must never bring superseded page text into a new turn.
  // Selection keeps system messages even when older exchanges fall out of the window.
  // Drop only conversation messages so shortened indexes and the digest still line up.
  let remaining = start;
  // Within the same run, compare the unmodified handoff against the pruned rebuild.
  const sourceMessages = resumed ? ctx.messages : pruneStalePageStateContext(ctx.messages);
  let messages = sourceMessages.filter((message, index) => {
    if (!remaining || index >= prefixEnd || message.role === "system") return true;
    remaining--;
    return false;
  });
  if (remaining) return built;
  for (const index of prior.shortened) {
    const result = messages[index];
    if (index >= prior.count || result?.role !== "toolResult")
      return { ...stats, reason: "shortening" };
    messages[index] = shortenResult(result, recoveryNotice);
  }
  // A rebuild may have removed signatures from older turns. Their stored
  // transcripts still contain the originals. Verify the exact edited prefix.
  const kept = new Set(messages);
  for (const index of prior.stripped ?? []) {
    if (index < prior.count) messages[index] = withoutSignedThinking(messages[index]!);
  }
  const fresh = built.context.messages;
  let verified = prior.count;
  const hashes = messages.slice(0, prior.count).map(hash);
  if (turnDigest(config, model, head, hashes) !== prior.digest) {
    const old = prior.diagnostics;
    if (!old) return { ...stats, reason: "digest" };
    const next = turnComponents(config, model, { ...ctx, messages }, hashes);
    const changed = old.messageDigests?.findIndex((value, i) => value !== hashes[i]?.slice(0, 12));
    const miss: TurnDiagnostic = {
      firstChangedMessage: changed === -1 ? undefined : changed,
      ...stats,
      reason: "digest",
      routeChanged: old.route !== next.route,
      systemChanged: old.system !== next.system,
      toolsChanged: old.tools !== next.tools,
      historyChanged: old.history !== next.history,
      ...(old.latest && {
        latestTurnChanged:
          old.latest.digest !==
          digest(hashes.filter((_, i) => messages[i]?.role !== "system").slice(-old.latest.count)),
      }),
    };
    // A redaction or expired result in the last turn need not rewrite the
    // history before it. Use only the fresh selection from that prompt on.
    if (!old.latest?.prefix || !miss.latestTurnChanged) return miss;
    verified -= old.latest.count;
    const prompt = messages[verified];
    if (
      prompt?.role !== "user" ||
      firstChange(messages, fresh) >= verified ||
      turnDigest(config, model, head, hashes.slice(0, verified)) !== old.latest.prefix
    )
      return miss;
  }
  // A valid digest proves what was sent, not that an old page still belongs in context.
  if (resumed && pruneForRebuild(messages, config.maxImagesPerPrompt) !== messages)
    return { ...stats, reason: "superseded-context" };
  if (resumed || verified !== prior.count || end !== last) {
    // Require the fresh suffix, including every intervening message. Signatures
    // from another turn can be bound to a different system prompt.
    const tail = messages.slice(verified);
    if (tail.some((message, i) => message !== fresh[fresh.length - tail.length + i]))
      return { ...stats, reason: "selection" };
    if (!resumed)
      messages = withoutThinkingFrom(
        messages,
        verified === prior.count && reply.role === "assistant" ? verified + 1 : verified,
      );
  }
  const overestimate = custom && verified === prior.count ? (prior.overestimate ?? 0) : 0;
  if (messages.length === fresh.length && messages.every((message, i) => message === fresh[i]))
    return {
      ...built,
      reusedTurn: true,
      overestimate,
      decision: { ...built.decision, turnReuse: { ...stats, reason: "matched" } },
    };
  // Retaining a prefix must not displace a summary, new evidence or newly selected history.
  const source = new Set(ctx.messages);
  const results = new Set(messages.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : [])));
  for (const message of fresh) {
    if (kept.has(message)) continue;
    if (message.role !== "toolResult" || source.has(message) || !results.has(message.toolCallId))
      return { ...stats, reason: "selection" };
  }
  const size = measure(ctx, messages);
  const limit = normalizedImageLimit(config.maxImagesPerPrompt);
  if (size.tokens - overestimate > available || (limit !== undefined && size.images > limit))
    return { ...stats, reason: "budget" };
  if (!custom) {
    const change = firstChange(messages, fresh);
    // Anything beyond the verified prefix must be written either way.
    const appendedTokens = size.tokens - measure(ctx, messages.slice(0, verified)).tokens;
    const rewritten =
      built.decision.estimatedInputTokens -
      appendedTokens -
      measure(ctx, fresh.slice(0, change)).tokens;
    const stale = size.tokens - built.decision.estimatedInputTokens;
    // A previous hit does not guarantee the provider still has the prefix.
    // Beyond five minutes risk at most one extra token per four saved on a hit.
    if (declared === undefined && age >= 300_000 && stale > 0 && stale * 4 > rewritten)
      return { ...stats, reason: "stale" };
    const caps = config.cacheCapabilities;
    const read = caps?.readCostPerMillion ?? model.cost?.cacheRead;
    const write =
      caps?.writeCostPerMillion ??
      (model.cost?.cacheWrite || caps?.inputCostPerMillion || model.cost?.input);
    if (stale > 0 && write > 0 && read > 0 && stale * read >= rewritten * (write - read))
      return { ...stats, reason: "cost" };
    // Bound the cost on subsequent calls too. Do not carry another entire
    // rewritten suffix in stale data just to save one write.
    if (stale >= REBUILD_MIN_SAVED_TOKENS && stale >= rewritten)
      return { ...stats, reason: "stale" };
  }
  return {
    reusedTurn: true,
    overestimate,
    context: { ...ctx, messages },
    cacheRequest: built.cacheRequest,
    decision: {
      ...built.decision,
      turnReuse: { ...stats, reason: verified === prior.count ? "retained" : "partial" },
      predictedCache: "likely-warm",
      estimatedInputTokens: size.tokens,
      droppedMessages: start,
      truncatedToolResults: prior.shortened.length,
    },
  };
}
