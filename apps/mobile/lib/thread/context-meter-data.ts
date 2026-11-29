import type { ModelCatalogEntry, ModelCredential, RpcOutput } from "@rakazo/contracts";

/**
 * How full a chat's model context is, from the server's own usage records: the prompt the
 * model last read for this bot (uncached input + cache read + cache write) plus the reply it
 * wrote, against that model's context window. Nothing here is estimated: a missing number shows
 * as a dash.
 */
export type ContextMeterData = {
  /** Null when the server has no recent answer recorded for the bot. */
  usedTokens: number | null;
  /** Null when neither the connection nor the catalog gives the model's window. */
  contextWindow: number | null;
  /** 0-100, rounded; null unless both figures are known. */
  percent: number | null;
  model: string | null;
};

type UsageRecord = RpcOutput<"usage/list">[number];

type UsageLike = Pick<
  UsageRecord,
  | "botId"
  | "provider"
  | "model"
  | "inputTokens"
  | "outputTokens"
  | "cacheReadTokens"
  | "cacheWriteTokens"
  | "operationKind"
  | "createdAt"
>;

type CatalogLike = Pick<ModelCatalogEntry, "provider" | "id" | "contextWindow">;
type CredentialLike = Pick<
  ModelCredential,
  "provider" | "modelId" | "contextWindow" | "modelSettings"
>;

/** Calls that answered in the chat; setup, retrieval, subagent and compaction calls read other prompts. */
function isAnswer(record: UsageLike): boolean {
  return record.operationKind === undefined || record.operationKind === "answer";
}

/** The newest answering call recorded for the bot, or null when the server has none. */
export function latestBotAnswer<T extends UsageLike>(
  records: readonly T[],
  botId: string,
): T | null {
  let latest: T | null = null;
  for (const record of records) {
    if (record.botId !== botId || !isAnswer(record) || record.inputTokens === null) continue;
    if (!latest || record.createdAt > latest.createdAt) latest = record;
  }
  return latest;
}

/** Tokens that call put in the context: its whole prompt and the reply it added. */
export function contextTokensOf(record: UsageLike): number | null {
  if (record.inputTokens === null) return null;
  return (
    record.inputTokens +
    (record.cacheReadTokens ?? 0) +
    (record.cacheWriteTokens ?? 0) +
    (record.outputTokens ?? 0)
  );
}

/**
 * The window the model runs with: a per-model setting on one of the provider's connections
 * first (what the runtime uses), then the connection's own limit for its model, then the
 * catalog's model card. Undefined when none of them says.
 */
export function contextWindowFor(
  provider: string,
  model: string,
  catalog: readonly CatalogLike[],
  credentials: readonly CredentialLike[],
): number | undefined {
  for (const credential of credentials) {
    if (credential.provider !== provider) continue;
    const setting = credential.modelSettings?.[model]?.contextWindow;
    if (setting) return setting;
  }
  for (const credential of credentials) {
    if (
      credential.provider === provider &&
      credential.modelId === model &&
      credential.contextWindow
    )
      return credential.contextWindow;
  }
  return catalog.find((entry) => entry.provider === provider && entry.id === model)?.contextWindow;
}

/** The model a chat answers with when it has no recorded call yet: the bot's own, else the Space default. */
export type ChatModelRef = { provider: string; model: string };

export function chatModelRef(
  bot: { modelProvider?: string | null; modelId?: string | null } | undefined,
  me: { defaultProvider?: string | null; defaultModel?: string | null } | undefined,
): ChatModelRef | undefined {
  if (bot?.modelProvider && bot.modelId) return { provider: bot.modelProvider, model: bot.modelId };
  if (me?.defaultProvider && me.defaultModel)
    return { provider: me.defaultProvider, model: me.defaultModel };
  return undefined;
}

/**
 * Always a meter for a bot chat: each figure the server can back is filled in, and a missing one
 * stays null so the strip shows a dash for it instead of disappearing.
 */
export function computeContextMeter(
  botId: string | undefined,
  records: readonly UsageLike[] | undefined,
  catalog: readonly CatalogLike[] | undefined,
  credentials: readonly CredentialLike[] | undefined,
  fallbackModel?: ChatModelRef,
): ContextMeterData | null {
  if (!botId) return null;
  const latest = records ? latestBotAnswer(records, botId) : null;
  const usedTokens = latest ? contextTokensOf(latest) : null;
  const ref = latest ? { provider: latest.provider, model: latest.model } : fallbackModel;
  const contextWindow =
    (ref && catalog
      ? contextWindowFor(ref.provider, ref.model, catalog, credentials ?? [])
      : undefined) ?? null;
  const percent =
    usedTokens !== null && contextWindow
      ? Math.min(100, Math.max(0, Math.round((usedTokens / contextWindow) * 100)))
      : null;
  return { usedTokens, contextWindow, percent, model: ref?.model ?? null };
}

/** "950", "81k", "1.05M" style counts, short enough for the strip over the composer. */
export function formatTokenCount(tokens: number): string {
  if (tokens < 1000) return String(Math.max(0, Math.round(tokens)));
  if (tokens < 999_500) return `${Math.round(tokens / 1000)}k`;
  return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
}
