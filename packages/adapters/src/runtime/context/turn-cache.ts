import { createHash } from "node:crypto";
import type { Api, Context, Message, Model } from "@earendil-works/pi-ai";
import type { AgentRunModel, AgentRunRequest } from "@rakazo/adapter-kit";
import { z } from "zod";
import { turnRetentionMs } from "../pi/usage/pi-cache-retention.js";
import { withoutSignedThinking, withoutThinkingFrom } from "../thinking-signatures.js";
import {
  normalizedImageLimit,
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
      tools: z.string().length(64),
      history: z.string().length(64),
      latest: z
        .object({
          count: z.number().int().positive(),
          digest: z.string().length(64),
          prefix: z.string().length(64).optional(),
        })
        .optional(),
      inputTokens: z.number().nonnegative().optional(),
    })
    .optional()
    .catch(undefined),
  stripped: z.array(z.number().int().nonnegative()).optional(),
  shortened: z.array(z.number().int().nonnegative()),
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

function turnDigest(config: AgentRunModel, model: Model<Api>, head: string, hashes: string[]) {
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
    | "stale"
    | "matched"
    | "partial"
    | "retained";
  earlierReply?: boolean;
  hintMiss?: TurnCacheMiss;
  ageMs?: number;
  previousInputTokens?: number;
  routeChanged?: boolean;
  systemChanged?: boolean;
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

/** The last stored message before the live prompt, shared with transcript capture. */
export function lastHistoryIndex(messages: readonly Message[]) {
  return messages.findLastIndex((m) =>
    Boolean((m as Message & { rakazoMessageId?: string }).rakazoMessageId),
  );
}

export function makeTurnCache(
  config: AgentRunModel,
  lastRequest: { model: Model<Api>; startedAt: number; inputTokens?: number },
  sent: Context & { head: string },
  hash: (message: Message) => string,
  shortenedResults: Iterable<Message>,
): TurnCache {
  const shortened = new Set(shortenedResults);
  // These edits can precede a checkpoint. The original worker's object identities
  // do not survive the round trip, but the message tags do.
  const stripped = sent.messages.flatMap((message, i) =>
    "rakazoRemovedThinking" in message ? [i] : [],
  );
  const hashes = sent.messages.map(hash);
  const lastHistory = lastHistoryIndex(sent.messages);
  const prefix =
    lastHistory < 0
      ? undefined
      : turnDigest(config, lastRequest.model, sent.head, hashes.slice(0, lastHistory + 1));
  const latest = hashes.filter((_, i) => i > lastHistory && sent.messages[i]?.role !== "system");
  return {
    startedAt: lastRequest.startedAt,
    count: sent.messages.length,
    digest: turnDigest(config, lastRequest.model, sent.head, hashes),
    diagnostics: {
      ...turnComponents(config, lastRequest.model, sent, hashes),
      latest: latest.length ? { count: latest.length, digest: digest(latest), prefix } : undefined,
      inputTokens: lastRequest.inputTokens,
    },
    ...(stripped.length ? { stripped } : {}),
    shortened: sent.messages.flatMap((message, i) =>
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

// Reconstruct only from this run's authorized messages. A changed tool, instruction,
// redaction, history boundary or route invalidates the hint across workers.
export function warmHistory(
  request: AgentRunRequest,
  ctx: Context,
  model: Model<Api>,
  built: Prepared,
  {
    head,
    available,
    hash,
    measure,
    recoveryNotice,
    firstChange,
  }: {
    head: string;
    available: number;
    hash(message: Message): string;
    measure(ctx: Context, messages: Message[]): Size;
    recoveryNotice: ContextSelectionOptions["toolResultRecoveryNotice"];
    firstChange(before: Message[], after: Message[]): number;
  },
): Prepared | TurnDiagnostic {
  if (request.turnCheckpoint) return { reason: "checkpoint" };
  if (request.recentRoutineHistory) return { reason: "routine" };
  const { strategy } = built.decision;
  if (strategy !== "retrieval" && strategy !== "cache-aware") return { reason: "strategy" };
  const config = request.model;
  const last = ctx.messages.findLastIndex((message) => message.role === "assistant");
  if (last < 0) return { reason: "no-assistant" };
  // Delivery receipts have no hint and a peer can use different instructions.
  // Choose one candidate, then verify the whole prefix against authorized history.
  const system = ctx.messages.filter((message) => message.role === "system");
  const current = turnComponents(config, model, { ...ctx, messages: system }, system.map(hash));
  const candidate = ctx.messages.findLastIndex((message: CachedReply) => {
    const hint = message[turnCache];
    if (message.role !== "assistant" || !hint) return false;
    const old = hint.diagnostics;
    if (!old) return true; // Older hints still get full digest verification.
    return (
      old.route === current.route && old.system === current.system && old.tools === current.tools
    );
  });
  const end = candidate < 0 ? last : candidate;
  const reply = ctx.messages[end] as CachedReply;
  const prior = reply[turnCache];
  if (!prior) return { reason: "no-hint", hintMiss: reply[turnCacheMiss] };
  if (built.cacheRequest.startedAt === undefined) return { reason: "no-clock" };
  const age = built.cacheRequest.startedAt - prior.startedAt;
  // For unknown protocols only a measured read or write creates a hint. Limit speculation to
  // a short follow-up, without advertising a provider retention guarantee.
  const retention = turnRetentionMs(model, config.cacheCapabilities) ?? 300_000;
  const stats = {
    ...(end !== last && { earlierReply: true }),
    ageMs: age,
    previousInputTokens: prior.diagnostics?.inputTokens,
  };
  if (age < 0) return { ...stats, reason: "clock-skew" };
  if (!retention) return { ...stats, reason: "disabled" };
  if (age >= retention) return { ...stats, reason: "expired" };
  if (prior.count > end) return { ...stats, reason: "history-boundary" };
  const start = end - prior.count;
  // A cache hit must never bring superseded page text into a new turn.
  // Selection keeps system messages even when older exchanges fall out of the window.
  // Drop only conversation messages so shortened indexes and the digest still line up.
  let remaining = start;
  let messages = pruneStalePageStateContext(ctx.messages).filter((message, index) => {
    if (!remaining || index >= end || message.role === "system") return true;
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
    const miss: TurnDiagnostic = {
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
  if (verified !== prior.count || end !== last) {
    // Require the fresh suffix, including every intervening message. Signatures
    // from another turn can be bound to a different system prompt.
    const tail = messages.slice(verified);
    if (tail.some((message, i) => message !== fresh[fresh.length - tail.length + i]))
      return { ...stats, reason: "selection" };
    messages = withoutThinkingFrom(messages, verified === prior.count ? verified + 1 : verified);
  }
  if (messages.length === fresh.length && messages.every((message, i) => message === fresh[i]))
    return {
      ...built,
      reusedTurn: true,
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
  if (size.tokens > available || (limit !== undefined && size.images > limit))
    return { ...stats, reason: "budget" };
  const change = firstChange(messages, fresh);
  // Anything beyond the verified prefix must be written either way.
  const appendedTokens = size.tokens - measure(ctx, messages.slice(0, verified)).tokens;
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
  if (stale > 0 && write > 0 && read > 0 && stale * read >= rewritten * (write - read))
    return { ...stats, reason: "cost" };
  // Bound the cost on subsequent calls too. Do not carry another entire
  // rewritten suffix in stale data just to save one write.
  if (stale >= REBUILD_MIN_SAVED_TOKENS && stale >= rewritten) return { ...stats, reason: "stale" };
  return {
    reusedTurn: true,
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
