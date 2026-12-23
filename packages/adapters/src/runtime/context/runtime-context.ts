import { createHash, randomBytes } from "node:crypto";
import type { Api, Context, Message, Model } from "@earendil-works/pi-ai";
import type { AdapterContext, AgentRunRequest, AgentUsage } from "@rakazo/adapter-kit";
import { DEFAULT_CONTEXT_STRATEGY } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import {
  effectiveContextWindow,
  effectiveOutputReserve,
  operatorMaxTokens,
  resolveCompletionMaxTokens,
} from "../pi/pi-runtime-limits.js";
import { turnRetentionMs } from "../pi/usage/pi-cache-retention.js";
import { withoutThinkingFrom } from "../thinking-signatures.js";
import {
  imagePartCount,
  normalizedImageLimit,
  pruneForRebuild,
  shortenResult,
  messageText as text,
  unreadToolResults,
} from "./context-pruning.js";
import type {
  CacheRequest,
  ContextBudget,
  ContextMessage,
  ContextSelectionOptions,
} from "./context-selection.js";
import {
  ContextBudgetError,
  ContextCacheTracker,
  estimateContextTokens,
  estimateMessageTokens,
  oncePerMessage,
  providerContextPrefix,
  selectContext,
} from "./context-selection.js";
import { openingCost, openingTokens, openingUser } from "./leading-user.js";
import {
  UNSHORTENED_TOOL_RESULTS,
  VERBATIM_TOOL_RESULTS,
  verbatimToolResults,
} from "./replayed-tool-results.js";
import {
  HISTORY_NAVIGATION_LEAD,
  historySnapshotEntry,
  navigationSnapshotsPrompt,
  RECALLED_MEMORY_LEAD,
} from "./runtime-context.prompt.js";
import type { OriginalMetadata } from "./stored-messages.js";
import { historyAnchor, storedMessagesStart } from "./stored-messages.js";
import type { LastCacheRequest, Size, TurnCache, TurnDiagnostic } from "./turn-cache.js";
import {
  COMPACTED_LEAD,
  hasStaleImages,
  makeTurnCache,
  measuredOverestimate,
  REBUILD_HEADROOM,
  REBUILD_MAX_STALE_IMAGES,
  REBUILD_MIN_SAVED_TOKENS,
  rebuildPaysOff,
  turnDigest,
  UNCACHED_REBUILD_MIN_SAVED_TOKENS,
  warmHistory,
} from "./turn-cache.js";

/** Minimum whole-result window, unless the full model budget requires clipping. */
const RECENT_TOOL_RESULTS_TO_KEEP = 3;
/**
 * Older results stay whole, newest first, up to this many tokens. Bounded apart from the model's
 * window so a large window does not mean re-sending every result on every call; a shortened one
 * keeps its recovery notice.
 */
const WHOLE_TOOL_RESULTS_MAX_TOKENS = 16_384;

const accountSalt = randomBytes(32);
const sharedCacheTracker = new ContextCacheTracker(() => Date.now());
interface ProjectionEntry {
  hash: string;
  catalogIds?: string[];
}
const projections = new Map<string, ProjectionEntry[]>();
const messageHash = (message: Message) =>
  createHash("sha256")
    .update(JSON.stringify(providerContextPrefix("", [], [message])))
    .digest("hex");
/** Short earlier history is kept whole, instead of snapshots, when it fits this many tokens. */
const SHORT_HISTORY_MAX_TOKENS = 16_384;
/** With snapshots, the latest messages are still replayed whole. */
const SNAPSHOT_RECENT_MESSAGES = 8;
const SNAPSHOT_CATALOG_MAX_ENTRIES = 64;
const SNAPSHOT_CATALOG_MAX_BYTES = 8192;
/** The context policy's tuning, part of the prompt version so a change shows up in run outcomes. */
export const CONTEXT_POLICY_SETTINGS = {
  defaultStrategy: DEFAULT_CONTEXT_STRATEGY,
  recentToolResultsToKeep: RECENT_TOOL_RESULTS_TO_KEEP,
  wholeToolResultsMaxTokens: WHOLE_TOOL_RESULTS_MAX_TOKENS,
  verbatimToolResults: [...VERBATIM_TOOL_RESULTS],
  unshortenedToolResults: [...UNSHORTENED_TOOL_RESULTS],
  rebuildMinSavedTokens: REBUILD_MIN_SAVED_TOKENS,
  rebuildMaxStaleImages: REBUILD_MAX_STALE_IMAGES,
  rebuildHeadroom: REBUILD_HEADROOM,
  uncachedRebuildMinSavedTokens: UNCACHED_REBUILD_MIN_SAVED_TOKENS,
  shortHistoryMaxTokens: SHORT_HISTORY_MAX_TOKENS,
  snapshotRecentMessages: SNAPSHOT_RECENT_MESSAGES,
  snapshotCatalogMaxEntries: SNAPSHOT_CATALOG_MAX_ENTRIES,
  snapshotCatalogMaxBytes: SNAPSHOT_CATALOG_MAX_BYTES,
} as const;
export interface Prepared {
  reusedTurn?: boolean;
  /** What a reused transcript's estimate is known to overstate. */
  overestimate?: number;
  context: Context;
  cacheRequest: CacheRequest;
  navigation?: { message: Message; catalogIds: string[] };
  decision: RuntimeContextDecision;
}
/** What the run last sent: the source messages it came from and the exact messages sent. */
interface SentTranscript {
  head: string;
  systemPrompt?: string;
  tools?: Context["tools"];
  source: string[];
  messages: Message[];
  projection: ProjectionEntry[];
  truncatedToolResults: number;
  /** Size of the transcript at the last rebuild, and calls appended to it since. */
  rebuiltTokens: number;
  appends: number;
}
export interface RuntimeContextDecision {
  strategy: AgentRunRequest["contextStrategy"];
  predictedCache: "likely-warm" | "likely-cold" | "unknown";
  estimatedInputTokens: number;
  droppedMessages: number;
  truncatedToolResults: number;
  observedReuse: boolean | null;
  turnReuse?: TurnDiagnostic;
}
/** Applies one shared free context policy immediately before every model call.
 * Original history is untrusted evidence. A cache hint can only retain authorized context.
 */
export function createRuntimeContextPolicy(
  request: AgentRunRequest,
  context?: Partial<AdapterContext>,
  options: {
    checkpointProof?: Pick<TurnCache, "count" | "digest" | "startedAt" | "overestimate">;
    cacheTracker?: ContextCacheTracker;
    imageTokens?: ContextBudget["imageTokens"];
    credentialScope?: string;
    /** Older tool text is shortened after this policy, so the provider counts another prompt. */
    replayProjected?: boolean;
    toolResultRecoveryNotice?: ContextSelectionOptions["toolResultRecoveryNotice"];
  } = {},
) {
  const cache = options.cacheTracker ?? sharedCacheTracker;
  const accountScope = createHash("sha256")
    .update(accountSalt)
    .update(
      JSON.stringify([
        context?.spaceId,
        context?.userId,
        request.botId,
        request.threadId,
        request.model.provider,
        request.model.baseUrl,
        request.model.apiKey,
        options.credentialScope,
        request.model.oauth?.credential,
      ]),
    )
    .digest("hex");
  const connectionIdentity = (model: Model<Api>) =>
    JSON.stringify([
      model.provider,
      model.baseUrl,
      Object.entries(model.headers ?? {}).sort(([left], [right]) => left.localeCompare(right)),
    ]);
  const projectionScope = (model: Model<Api>) =>
    createHash("sha256")
      .update(JSON.stringify([accountScope, connectionIdentity(model), model.id]))
      .digest("hex");
  let pending: CacheRequest | undefined;
  let pendingProjection:
    | { scope: string; entries: ProjectionEntry[]; model: Model<Api> }
    | undefined;
  let decision: RuntimeContextDecision | undefined;
  let metadataPresent = false;
  let warnedOutputClamp = false;
  /** The model's window, or the run's own context budget when that is smaller. */
  function windowOf(model: Model<Api>): number {
    const window = request.model.contextWindow ?? model.contextWindow;
    return effectiveContextWindow(window, request.contextBudgetTokens);
  }
  function outputReserve(model: Model<Api>): number {
    const contextWindow = windowOf(model);
    const configuredMaxTokens = resolveCompletionMaxTokens(
      model.maxTokens,
      request.model.maxTokens,
      undefined,
      model.reasoning,
      undefined,
      operatorMaxTokens(model),
    );
    const reserve = effectiveOutputReserve(contextWindow, configuredMaxTokens);
    if (reserve < configuredMaxTokens && !warnedOutputClamp) {
      warnedOutputClamp = true;
      getLogger().warn("Model output limit clamped to preserve context room", {
        configuredMaxTokens: request.model.maxTokens ?? configuredMaxTokens,
        effectiveMaxTokens: reserve,
        contextWindow,
      });
    }
    return reserve;
  }
  const trimPercent = request.model.contextTrimPercent;
  /**
   * How much the estimate of the last sent transcript exceeds what the provider counted. Used only
   * with the model's own trim point, and only while that transcript is extended: new messages and
   * rebuilds keep their plain estimate.
   */
  let overestimate = 0;
  let sent: SentTranscript | undefined;
  let sizes = new WeakMap<Message[], Size>();
  let lastRequest: LastCacheRequest | undefined;

  // Only remember shortening actually sent, never speculative rebuild candidates.
  const shortenedResults = new Map<string, Message>();
  const hash = oncePerMessage(messageHash);
  // An estimate scans every character, so a long run must not repeat it for each model call.
  const messageTokens = oncePerMessage((message: ContextMessage) =>
    estimateMessageTokens(message, options.imageTokens),
  );
  const historyById = new Map(
    request.history.filter((message) => message.id).map((message) => [message.id!, message]),
  );
  function original(message: Message) {
    const metadata = message as Message & OriginalMetadata;
    if (metadata.rakazoMessageId) return historyById.get(metadata.rakazoMessageId);
    if (metadataPresent && !metadata.rakazoHistory) return undefined;
    const content = text(message);
    // Older persisted checkpoints replay own replies as user text "Assistant: ...".
    return request.history.find(
      (stored) =>
        content === stored.content ||
        (stored.role === "assistant" && content === `Assistant: ${stored.content}`),
    );
  }
  function navigation(ids: string[]): Message | undefined {
    const stored = ids.map((id) => historyById.get(id));
    if (stored.some((item) => !item)) return;
    return {
      role: "user",
      timestamp: 0,
      content: navigationSnapshotsPrompt(stored.map((item) => item!)),
    };
  }
  function project(
    ctx: Context,
    model: Model<Api>,
  ): { messages: Message[]; catalogIds: string[]; navigation?: Message } | undefined {
    const prior = projections.get(projectionScope(model));
    if (!prior) return;
    const result: Message[] = [];
    let latestMatchedIndex = -1;
    let catalogIds: string[] = [];
    let catalogMessage: Message | undefined;
    const indexesByHash = new Map<string, number[]>();
    for (const [index, message] of ctx.messages.entries()) {
      const hash = messageHash(message);
      const indexes = indexesByHash.get(hash) ?? [];
      indexes.push(index);
      indexesByHash.set(hash, indexes);
    }
    for (const entry of prior) {
      if (entry.catalogIds) {
        const rebuilt = navigation(entry.catalogIds);
        if (!rebuilt || messageHash(rebuilt) !== entry.hash) return;
        result.push(rebuilt);
        catalogIds = entry.catalogIds;
        catalogMessage = rebuilt;
      } else {
        const index = indexesByHash.get(entry.hash)?.shift();
        if (index === undefined) return;
        result.push(ctx.messages[index]!);
        latestMatchedIndex = Math.max(latestMatchedIndex, index);
      }
    }
    result.push(...ctx.messages.slice(latestMatchedIndex + 1));
    return { messages: result, catalogIds, navigation: catalogMessage };
  }
  /** The run's context built from scratch: history selection, pruning and shortening. */
  function rebuild(
    source: Context,
    model: Model<Api>,
    reserve: number,
    modelWindow = windowOf(model),
    reserveOpening = false,
  ): Prepared {
    const pruned = pruneForRebuild(source.messages, request.model.maxImagesPerPrompt);
    const ctx = pruned === source.messages ? source : { ...source, messages: pruned };
    const standaloneHistoryFallback =
      request.contextStrategy === undefined &&
      (!request.executeTool ||
        !["read_history", "search_history"].every((name) =>
          request.tools.some((tool) => tool.name === name),
        ));
    // An explicitly declared cache window opts this connection into prefix reuse.
    // Without history retrieval, preserve fitting originals instead of replacing
    // them with cold snapshots the caller cannot follow back to the source.
    // Unknown/disabled caches retain the default; explicit overrides still win.
    const retention = request.model.cacheCapabilities?.retentionMs;
    const strategy =
      // A restored turn must fit even when the unbounded diagnostic baseline was selected.
      (request.turnCheckpoint && request.contextStrategy === "current"
        ? DEFAULT_CONTEXT_STRATEGY
        : request.contextStrategy) ??
      (!standaloneHistoryFallback &&
      request.model.cacheCapabilities?.retentionMode !== "none" &&
      typeof retention === "number" &&
      Number.isFinite(retention) &&
      retention > 0
        ? "cache-aware"
        : DEFAULT_CONTEXT_STRATEGY);
    metadataPresent = ctx.messages.some((message) =>
      Boolean((message as Message & OriginalMetadata).rakazoHistory),
    );
    const fullPrefix = providerContextPrefix(ctx.systemPrompt ?? "", ctx.tools ?? [], ctx.messages);
    const cacheRequest: CacheRequest = cache.stamp({
      accountScope,
      connectionId: createHash("sha256").update(connectionIdentity(model)).digest("hex"),
      modelId: model.id,
      prefix: fullPrefix,
      prefixTokens: estimateContextTokens(fullPrefix, options.imageTokens),
      capabilities: request.model.cacheCapabilities,
    });
    let predictedCache = cache.predict(cacheRequest);
    // Routine assembly already selects a bounded history of owner turns and prior results.
    const { recentRoutineHistory } = request;
    // A checkpoint may contain the only copy of the navigation catalog. It remains optional
    // if the live turn needs the space, just like a catalog built from the original messages.
    const restoredNavigation = request.turnCheckpoint
      ? ctx.messages.find(
          (message) =>
            message.role === "user" &&
            message.timestamp === 0 &&
            typeof message.content === "string" &&
            message.content !== request.prompt &&
            message.content.startsWith(HISTORY_NAVIGATION_LEAD) &&
            !("rakazoHistory" in message),
        )
      : undefined;
    let projected: ReturnType<typeof project>;
    if (
      !restoredNavigation &&
      !recentRoutineHistory &&
      strategy === "cache-aware" &&
      predictedCache !== "likely-warm"
    ) {
      const candidate = project(ctx, model);
      if (candidate) {
        const prefix = providerContextPrefix(
          ctx.systemPrompt ?? "",
          ctx.tools ?? [],
          candidate.messages,
        );
        const prediction = cache.predict({
          ...cacheRequest,
          prefix,
          prefixTokens: estimateContextTokens(prefix, options.imageTokens),
        });
        if (prediction === "likely-warm") {
          projected = candidate;
          predictedCache = prediction;
        }
      }
    }
    if (strategy === "current") {
      return {
        context: ctx,
        cacheRequest,
        decision: {
          strategy,
          predictedCache,
          estimatedInputTokens: cacheRequest.prefixTokens + openingCost(ctx.messages),
          droppedMessages: 0,
          truncatedToolResults: 0,
          observedReuse: null,
        },
      };
    }
    // Metadata distinguishes repeated historical requests from the live request.
    let messages = (projected?.messages ?? ctx.messages).map(
      (message) => shortenedResults.get(hash(message)) ?? message,
    );
    let navigationMessage = projected?.navigation ?? restoredNavigation;
    let currentIndex = messages.findIndex(
      (message) =>
        message.role === "user" &&
        message !== navigationMessage &&
        !(message as Message & OriginalMetadata).rakazoHistory &&
        !original(message),
    );
    if (currentIndex < 0)
      currentIndex = messages.findLastIndex((message) => message.role === "user");
    if (currentIndex < 0) currentIndex = 0;
    const currentMessage = messages[currentIndex];
    // Steering, follow-ups and finished shells arrive as user messages during the
    // run. Give each its own exchange so it does not push older history out:
    // a moved first message rewrites the provider's whole cached prefix.
    const laterUserMessages = messages
      .slice(currentIndex + 1)
      .filter((message) => message.role === "user").length;
    let protectedIndexes = messages.flatMap((message, index) =>
      message.role === "system" ||
      message === restoredNavigation ||
      (index >= currentIndex && message.role === "user")
        ? [index]
        : [],
    );
    const fixed =
      estimateContextTokens(ctx.systemPrompt ?? "") +
      estimateContextTokens(ctx.tools ?? []) +
      (reserveOpening ? openingTokens : 0);
    // Recent history and navigation have their own bounds. Active tool progress
    // uses the model budget, less the headroom a window-forced rebuild leaves.
    const contextWindow = modelWindow;
    let catalogIds = projected?.catalogIds ?? [];
    const budget = {
      contextWindow,
      outputReserve: reserve,
      systemPrompt: ctx.systemPrompt ?? "",
      tools: ctx.tools ?? [],
      imageTokens: options.imageTokens,
      ...(reserveOpening ? { extraContext: openingUser } : {}),
      fixedTokens: fixed,
    };
    const useSnapshots =
      !restoredNavigation &&
      !recentRoutineHistory &&
      (strategy === "snapshots" ||
        (strategy === "cache-aware" && predictedCache !== "likely-warm"));
    const historical = messages.slice(0, currentIndex);
    const historicalContent = historical.filter((message) => message.role !== "system");
    const shortHistoryAllowance = Math.min(
      SHORT_HISTORY_MAX_TOKENS,
      Math.max(0, Math.floor((contextWindow - reserve - fixed) / 4)),
    );
    // Short originals can cost less than another lookup. Retain them when their
    // complete estimated payload fits a bounded share of the resolved window.
    const retainShortHistory =
      useSnapshots &&
      estimateContextTokens(
        providerContextPrefix("", [], historicalContent),
        options.imageTokens,
      ) <= shortHistoryAllowance;
    if (useSnapshots && !retainShortHistory) {
      const recentStart = storedMessagesStart(historical, SNAPSHOT_RECENT_MESSAGES);
      const old = historical.slice(0, recentStart);
      let catalog = "";
      const maximum = Math.min(
        SNAPSHOT_CATALOG_MAX_BYTES,
        Math.max(0, Math.floor((contextWindow - reserve - fixed) / 4)),
      );
      catalogIds = [];
      for (const message of old.slice(-SNAPSHOT_CATALOG_MAX_ENTRIES).reverse()) {
        const stored = original(message);
        // A reply replayed with its tool calls spans several messages; list it once.
        if (!stored?.id || catalogIds.includes(stored.id)) continue;
        const entry = historySnapshotEntry(stored);
        if (Buffer.byteLength(entry + catalog, "utf8") > maximum) break;
        catalog = entry + catalog;
        catalogIds.unshift(stored.id);
      }
      const earlierSystem = historical
        .slice(0, recentStart)
        .filter((message) => message.role === "system");
      messages = [
        ...earlierSystem,
        ...historical.slice(recentStart),
        ...messages.slice(currentIndex),
      ];
      protectedIndexes = messages.flatMap((message, index) =>
        message.role === "system" ||
        (index >= earlierSystem.length + historical.length - recentStart && message.role === "user")
          ? [index]
          : [],
      );
      if (catalog) {
        const catalogMessage = navigation(catalogIds)!;
        // Include the bounded catalog only if required content leaves room for it.
        const required = protectedIndexes.map((index) => messages[index]!);
        if (
          fixed +
            estimateContextTokens(required, options.imageTokens) +
            estimateContextTokens(catalogMessage) <
          contextWindow - reserve
        ) {
          const insertIndex = messages[0]?.role === "system" ? 1 : 0;
          messages.splice(insertIndex, 0, catalogMessage);
          navigationMessage = catalogMessage;
          protectedIndexes = [
            insertIndex,
            ...protectedIndexes.map((index) => index + Number(index >= insertIndex)),
          ];
        }
      }
    }
    const summaries = ctx.messages.filter(
      (message) =>
        (message as Message & OriginalMetadata).rakazoHistory &&
        !(message as Message & OriginalMetadata).rakazoMessageId &&
        (text(message).startsWith(COMPACTED_LEAD) ||
          text(message).startsWith(`${RECALLED_MEMORY_LEAD} `)),
    );
    for (const summary of summaries) {
      const required = protectedIndexes.map((index) => messages[index]!);
      if (
        fixed +
          estimateContextTokens(required, options.imageTokens) +
          estimateContextTokens(summary, options.imageTokens) >=
        contextWindow - reserve
      )
        continue;
      if (!messages.includes(summary)) {
        const insertIndex = messages[0]?.role === "system" ? 1 : 0;
        messages.splice(insertIndex, 0, summary);
        protectedIndexes = protectedIndexes.map((index) => index + Number(index >= insertIndex));
        if (currentIndex >= insertIndex) currentIndex += 1;
      }
      protectedIndexes.push(messages.indexOf(summary));
    }
    // Completed loop steps remain useful task state even when their verbose
    // evidence is old. Keep the protocol and controls so dropping large bodies
    // does not make the agent restart work it has already completed.
    const latestToolCall = messages.findLastIndex(
      (message) =>
        message.role === "assistant" && message.content.some((part) => part.type === "toolCall"),
    );
    // Expand the minimum window within three quarters of the input budget,
    // leaving room for conversation as well as the separately reserved output.
    const wholeResultAllowance = Math.min(
      WHOLE_TOOL_RESULTS_MAX_TOKENS,
      Math.max(0, (contextWindow - reserve - fixed) * (1 - REBUILD_HEADROOM)),
    );
    const recentToolResults = new Set<number>();
    let wholeResultTokens = 0;
    const resultIndexes = messages.flatMap((message, index) =>
      message.role === "toolResult" ? [index] : [],
    );
    for (const index of resultIndexes.reverse()) {
      const tokens = messageTokens(messages[index]!);
      if (
        recentToolResults.size >= RECENT_TOOL_RESULTS_TO_KEEP &&
        wholeResultTokens + tokens > wholeResultAllowance
      )
        break;
      recentToolResults.add(index);
      wholeResultTokens += tokens;
    }
    const keptWhole = verbatimToolResults(messages, request.verbatimMcpServers);
    const shortenOlderResults = (keepRecent: boolean) =>
      messages.map((message, index) => {
        if (
          message.role !== "toolResult" ||
          index >= latestToolCall ||
          (keepRecent && recentToolResults.has(index)) ||
          (message.toolName !== undefined && UNSHORTENED_TOOL_RESULTS.has(message.toolName)) ||
          keptWhole[index]
        )
          return message;
        return shortenResult(message, options.toolResultRecoveryNotice);
      });
    const selectionOptions = {
      budget,
      messageTokens,
      strategy,
      protectedIndexes,
      leadingUserTokens: reserveOpening ? 0 : openingTokens,
      verbatimMcpServers: request.verbatimMcpServers,
      toolResultRecoveryNotice: options.toolResultRecoveryNotice,
      cacheWarmth: predictedCache,
      recentExchanges:
        recentRoutineHistory || retainShortHistory || standaloneHistoryFallback
          ? messages.length
          : 8 + laterUserMessages,
      notAnExchange: (message: ContextMessage) =>
        message === restoredNavigation ||
        text(message as Message).startsWith(`${RECALLED_MEMORY_LEAD} `),
      // Eight exchanges is a floor: a request often depends on a decision made before them
      // without sounding like a question about the past, so the bot never thinks to search.
      ...(strategy === "retrieval"
        ? {
            earlier: { before: currentIndex, tokens: shortHistoryAllowance, anchor: historyAnchor },
          }
        : {}),
    };
    const navigationIndex = navigationMessage ? messages.indexOf(navigationMessage) : -1;
    const selectForTurn = (history: Message[]) => {
      if (!protectedIndexes.includes(navigationIndex))
        return selectContext(history, selectionOptions);
      try {
        return selectContext(history, { ...selectionOptions, truncateToolResults: false });
      } catch (error) {
        if (!(error instanceof ContextBudgetError)) throw error;
        // The catalog is recoverable through history tools. Release it before shortening
        // evidence from the latest tool step.
        return selectContext(history, {
          ...selectionOptions,
          protectedIndexes: protectedIndexes.filter((index) => index !== navigationIndex),
        });
      }
    };
    const retained = shortenOlderResults(true);
    let selected: ReturnType<typeof selectContext<Message>> | undefined;
    try {
      // Measure the context selection actually keeps, not history it will discard.
      // Whole recent results must not crowd out any progress from the current run.
      const candidate = selectContext(retained, {
        ...selectionOptions,
        truncateToolResults: false,
      });
      const kept = new Set(candidate.messages);
      const activeStart = currentMessage ? retained.indexOf(currentMessage) : 0;
      if (retained.slice(activeStart).every((message) => kept.has(message))) {
        selected = candidate;
        if (sent) {
          const fallback = selectForTurn(shortenOlderResults(false));
          // Whole results must not evict an otherwise stable prefix: signed thinking
          // before the first shortened result still depends on that history.
          if (
            firstChange(sent.messages, candidate.messages) <
            firstChange(sent.messages, fallback.messages)
          )
            selected = fallback;
        }
      }
    } catch (error) {
      if (!(error instanceof ContextBudgetError)) throw error;
    }
    selected ??= selectForTurn(shortenOlderResults(false));
    const opening = openingCost(selected.messages);
    const inputTokens =
      selected.estimatedInputTokens + opening - (reserveOpening ? openingTokens : 0);
    // Selection can drop the first user turn and expose an assistant reply at the start.
    // Reserve the inserted opener and repeat selection only if it would exceed the window.
    if (!reserveOpening && opening > 0 && inputTokens + reserve > contextWindow)
      return rebuild(source, model, reserve, modelWindow, true);
    const shortenedStructuredResults = selected.messages.filter((message) => {
      if (message.role !== "toolResult") return false;
      const content = text(message);
      const notice = options.toolResultRecoveryNotice?.(message.toolCallId);
      if (notice && content.startsWith(notice)) return true;
      try {
        return JSON.parse(content)?.contextTruncated === true;
      } catch {
        return false;
      }
    }).length;
    return {
      context: { ...ctx, messages: selected.messages },
      cacheRequest,
      ...(navigationMessage && catalogIds.length
        ? { navigation: { message: navigationMessage, catalogIds } }
        : {}),
      decision: {
        strategy,
        predictedCache,
        estimatedInputTokens: inputTokens,
        droppedMessages: Math.max(0, ctx.messages.length - selected.messages.length),
        truncatedToolResults: Math.max(selected.truncatedToolResults, shortenedStructuredResults),
        observedReuse: null,
      },
    };
  }
  /** Records the context about to be sent for cache prediction and cross-run reuse. */
  function commit(
    context: Context,
    built: Prepared,
    projection: ProjectionEntry[],
    model: Model<Api>,
    fields: Partial<Pick<RuntimeContextDecision, "droppedMessages" | "truncatedToolResults">> = {},
  ): Context {
    const prefix = providerContextPrefix(
      context.systemPrompt ?? "",
      context.tools ?? [],
      context.messages,
    );
    const prefixTokens =
      // The model's own trim point compares one measure of the whole prompt throughout.
      context === built.context && trimPercent === undefined
        ? built.decision.estimatedInputTokens
        : measure(context, context.messages).tokens;
    pending = { ...built.cacheRequest, prefix, prefixTokens };
    lastRequest = undefined;
    pendingProjection = { scope: projectionScope(model), entries: projection, model };
    decision = {
      ...built.decision,
      ...fields,
      predictedCache:
        built.reusedTurn && context === built.context ? "likely-warm" : cache.predict(pending),
      estimatedInputTokens: prefixTokens,
    };
    return context;
  }
  function measure(ctx: Context, messages: Message[]): Size {
    const known = sizes.get(messages);
    if (known) return known;
    const size = {
      tokens:
        estimateContextTokens(
          providerContextPrefix(ctx.systemPrompt ?? "", ctx.tools ?? [], messages),
          options.imageTokens,
        ) + openingCost(messages),
      images: messages.reduce((count, message) => count + imagePartCount(message), 0),
    };
    sizes.set(messages, size);
    return size;
  }
  /**
   * A rebuild that leaves part of `available` free for the next steps, or none when the run needs
   * that part. Room must not shorten evidence that `whole` keeps and the model has yet to read.
   * It aims lower by what the provider counts above the estimate, or the next step trims again.
   */
  function rebuildWithHeadroom(
    ctx: Context,
    model: Model<Api>,
    reserve: number,
    available: number,
    whole: Prepared,
  ): Prepared | undefined {
    let smaller: Prepared;
    try {
      const target = Math.floor(available * (1 - REBUILD_HEADROOM)) + Math.min(0, overestimate);
      smaller = rebuild(ctx, model, reserve, reserve + target);
    } catch (error) {
      if (error instanceof ContextBudgetError) return undefined;
      throw error;
    }
    if (measure(ctx, smaller.context.messages).tokens > available) return undefined;
    const before = unreadToolResults(whole.context.messages);
    const after = unreadToolResults(smaller.context.messages);
    return before.length === after.length && firstChange(before, after) === before.length
      ? smaller
      : undefined;
  }
  function firstChange(before: Message[], after: Message[]): number {
    const length = Math.min(before.length, after.length);
    for (let index = 0; index < length; index++) {
      if (hash(before[index]!) !== hash(after[index]!)) return index;
    }
    return length;
  }
  return {
    /**
     * Each model call in a run gets the transcript the previous call was sent, byte for byte,
     * followed by whatever the run appended since. Rewriting an earlier message breaks the
     * provider's cached prefix and invalidates every later signed thinking block, which
     * providers that bind reasoning to its conversation reject. The context is rebuilt only when
     * that fixes a limit the appended transcript breaks (the model's window, its own trim point
     * or image limit) or, without a trim point of its own, when rebuildPaysOff; thinking from the
     * first rewritten message on is then dropped.
     */
    prepareContext(ctx: Context, model: Model<Api>, maxOutputTokens?: number): Context {
      // Sizes hold for one call's instructions and tools; the caller may grow its array later.
      sizes = new WeakMap();
      const reserve = maxOutputTokens ?? outputReserve(model);
      const available = windowOf(model) - reserve;
      /** Where trimming starts: the whole window, or the model's own share of it. */
      const trimAt = Math.min(available, (windowOf(model) * (trimPercent ?? 100)) / 100);
      let built = rebuild(ctx, model, reserve);
      const head = createHash("sha256")
        .update(JSON.stringify([ctx.systemPrompt ?? "", ctx.tools ?? []]))
        .digest("hex");
      const source = ctx.messages.map(hash);
      const previous = sent;
      if (!previous) {
        const candidate = warmHistory(request, ctx, model, built, {
          checkpointProof: options.checkpointProof,
          head,
          available: trimAt,
          hash,
          measure,
          recoveryNotice: options.toolResultRecoveryNotice,
          firstChange,
        });
        if ("reason" in candidate) built.decision.turnReuse = candidate;
        else built = candidate;
      }
      const appended =
        previous?.head === head &&
        previous.source.length <= source.length &&
        previous.source.every((value, index) => source[index] === value)
          ? [...previous.messages, ...ctx.messages.slice(previous.source.length)]
          : undefined;
      if (!appended && trimPercent !== undefined) {
        overestimate = built.overestimate ?? 0;
        const tokens = measure(ctx, built.context.messages).tokens - overestimate;
        const smaller =
          tokens > trimAt ? rebuildWithHeadroom(ctx, model, reserve, trimAt, built) : undefined;
        if (smaller) {
          smaller.decision.turnReuse = built.decision.turnReuse;
          built = smaller;
          overestimate = 0;
        }
      }
      let append = false;
      if (previous && appended) {
        const retention = turnRetentionMs(model, request.model.cacheCapabilities);
        const expired =
          retention !== undefined &&
          lastRequest &&
          built.cacheRequest.startedAt !== undefined &&
          built.cacheRequest.startedAt - lastRequest.startedAt >= retention;
        const imageLimit = normalizedImageLimit(request.model.maxImagesPerPrompt);
        const overTokens = (size: Size) => size.tokens > available;
        const overImages = (size: Size) => imageLimit !== undefined && size.images > imageLimit;
        const estimated = measure(ctx, appended);
        const kept = { ...estimated, tokens: estimated.tokens - overestimate };
        const fresh = measure(ctx, built.context.messages);
        const unchanged = firstChange(appended, built.context.messages);
        const smaller =
          kept.tokens > trimAt && !overTokens(fresh)
            ? (rebuildWithHeadroom(ctx, model, reserve, trimAt, built) ??
              // Past a trim point that leaves no room, only the full window forces a rebuild.
              (trimAt < available && overTokens(kept)
                ? rebuildWithHeadroom(ctx, model, reserve, available, built)
                : undefined))
            : undefined;
        // Each limit is enforced on its own: a rebuild that fixes the image count is still
        // taken when the text stays too large for the window, and the other way round.
        if (smaller) built = smaller;
        else if (
          !(overTokens(kept) && !overTokens(fresh)) &&
          !(overImages(kept) && !overImages(fresh))
        )
          append =
            overTokens(kept) ||
            overImages(kept) ||
            !(trimPercent !== undefined
              ? hasStaleImages(kept, fresh)
              : rebuildPaysOff(
                  kept,
                  fresh,
                  // Weighed only against at least this much stale content.
                  kept.tokens - fresh.tokens < REBUILD_MIN_SAVED_TOKENS
                    ? 0
                    : fresh.tokens -
                        measure(ctx, built.context.messages.slice(0, unchanged)).tokens,
                  previous.rebuiltTokens,
                  previous.appends,
                  retention === 0 || expired,
                ));
        if (!append) overestimate = 0;
      }
      if (previous && appended && append) {
        const projection = [
          ...previous.projection,
          ...ctx.messages.slice(previous.source.length).map((message) => ({ hash: hash(message) })),
        ];
        sent = {
          ...previous,
          source,
          messages: appended,
          projection,
          appends: previous.appends + 1,
        };
        return commit({ ...ctx, messages: appended }, built, projection, model, {
          droppedMessages: Math.max(0, ctx.messages.length - appended.length),
          truncatedToolResults: previous.truncatedToolResults,
        });
      }
      const messages = previous
        ? withoutThinkingFrom(
            built.context.messages,
            previous.head === head
              ? firstChange(appended ?? previous.messages, built.context.messages)
              : 0,
          )
        : request.turnCheckpoint
          ? withoutThinkingFrom(
              built.context.messages,
              firstChange(ctx.messages, built.context.messages),
            )
          : built.context.messages;
      const projection = messages.map((message) => ({
        hash: hash(message),
        ...(message === built.navigation?.message
          ? { catalogIds: built.navigation.catalogIds }
          : {}),
      }));
      const originalResults = new Map(
        ctx.messages.flatMap((message) =>
          message.role === "toolResult" ? [[message.toolCallId, message] as const] : [],
        ),
      );
      for (const message of messages) {
        if (message.role !== "toolResult") continue;
        const original = originalResults.get(message.toolCallId);
        if (original && text(message).length < text(original).length) {
          shortenedResults.set(hash(original), message);
        }
      }
      sent = {
        head,
        systemPrompt: ctx.systemPrompt,
        tools: ctx.tools,
        source,
        // A copy, so a caller that later grows the array it passed in cannot change the record.
        messages: [...messages],
        projection,
        truncatedToolResults: built.decision.truncatedToolResults,
        rebuiltTokens: measure(ctx, messages).tokens,
        appends: 0,
      };
      return commit(
        messages === built.context.messages ? built.context : { ...built.context, messages },
        built,
        projection,
        model,
      );
    },
    onUsage(usage: AgentUsage | null | undefined, upstream?: LastCacheRequest["upstream"]) {
      if (!pending) return;
      const reported =
        usage &&
        [
          usage.inputTokens,
          usage.outputTokens,
          usage.cacheReadTokens,
          usage.cacheWriteTokens,
          usage.totalTokens,
        ].some((value) => typeof value === "number" && Number.isFinite(value));
      if (!reported) {
        pending = undefined;
        pendingProjection = undefined;
        return;
      }
      if (trimPercent !== undefined && !options.replayProjected)
        overestimate = measuredOverestimate(pending.prefixTokens, usage) ?? overestimate;
      const pendingModel = pendingProjection?.model;
      if (
        pendingModel &&
        pending.startedAt !== undefined &&
        pending.prefixTokens >= (request.model.cacheCapabilities?.minimumTokens ?? 0)
      ) {
        const retention = turnRetentionMs(pendingModel, request.model.cacheCapabilities);
        const observedCache =
          (usage?.cacheReadTokens ?? 0) > 0 || (usage?.cacheWriteTokens ?? 0) > 0;
        if (trimPercent !== undefined || (retention === undefined ? observedCache : retention > 0))
          lastRequest = {
            model: pendingModel,
            upstream,
            startedAt: pending.startedAt,
            overestimate: overestimate || undefined,
            inputTokens:
              usage?.inputTokens != null && usage.cacheReadTokens != null
                ? usage.inputTokens + usage.cacheReadTokens + (usage.cacheWriteTokens ?? 0)
                : undefined,
          };
      }
      const observation = cache.record(pending, usage?.cacheReadTokens);
      if (decision) decision.observedReuse = observation.observedReuse;
      pending = undefined;
      if (pendingProjection) {
        projections.delete(pendingProjection.scope);
        projections.set(pendingProjection.scope, pendingProjection.entries);
        while (projections.size > 256) projections.delete(projections.keys().next().value!);
        pendingProjection = undefined;
      }
    },
    checkpointProof() {
      if (!lastRequest || !sent?.messages.length) return;
      return {
        count: sent.messages.length,
        startedAt: lastRequest.startedAt,
        overestimate: lastRequest.overestimate,
        digest: turnDigest(request.model, lastRequest.model, sent.head, sent.messages.map(hash)),
      };
    },
    turnCache(): TurnCache | undefined {
      if (!lastRequest || !sent?.messages.length) return;
      return makeTurnCache(request, lastRequest, sent, hash, shortenedResults.values());
    },
    remainingInputTokens(model: Model<Api>, outputTokens?: number) {
      return decision
        ? windowOf(model) -
            (outputTokens ?? outputReserve(model)) -
            (decision.estimatedInputTokens - overestimate)
        : 0;
    },
    getDecision(): RuntimeContextDecision | undefined {
      return decision ? { ...decision } : undefined;
    },
  };
}
