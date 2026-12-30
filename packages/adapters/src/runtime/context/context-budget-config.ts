export const DEFAULT_CONTEXT_BUDGETS = {
  shortHistoryMaxTokens: 16_384,
  snapshotRecentMessages: 8,
  snapshotCatalogMaxEntries: 64,
  snapshotCatalogMaxBytes: 8_192,
  maxCompactedSummaryChars: 20_000,
  historyWindowSize: 50,
  compactionBatchSize: 50,
} as const;

export interface ContextBudgets {
  shortHistoryMaxTokens: number;
  snapshotRecentMessages: number;
  snapshotCatalogMaxEntries: number;
  snapshotCatalogMaxBytes: number;
  maxCompactedSummaryChars: number;
  historyWindowSize: number;
  compactionBatchSize: number;
}

const MAX_SAFE_BUDGET = 10_000_000;

function readPositiveInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  max = MAX_SAFE_BUDGET,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be a positive integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}.`);
  }
  return value;
}

/**
 * Resolve optional environment overrides for context strategy budgets.
 * Unset or blank variables keep Rakazo's existing defaults unchanged.
 */
export function resolveContextBudgets(
  env: Record<string, string | undefined> = process.env,
): ContextBudgets {
  return {
    shortHistoryMaxTokens: readPositiveInt(
      env,
      "RAKAZO_SHORT_HISTORY_MAX_TOKENS",
      DEFAULT_CONTEXT_BUDGETS.shortHistoryMaxTokens,
    ),
    snapshotRecentMessages: readPositiveInt(
      env,
      "RAKAZO_SNAPSHOT_RECENT_MESSAGES",
      DEFAULT_CONTEXT_BUDGETS.snapshotRecentMessages,
    ),
    snapshotCatalogMaxEntries: readPositiveInt(
      env,
      "RAKAZO_SNAPSHOT_CATALOG_MAX_ENTRIES",
      DEFAULT_CONTEXT_BUDGETS.snapshotCatalogMaxEntries,
    ),
    snapshotCatalogMaxBytes: readPositiveInt(
      env,
      "RAKAZO_SNAPSHOT_CATALOG_MAX_BYTES",
      DEFAULT_CONTEXT_BUDGETS.snapshotCatalogMaxBytes,
    ),
    maxCompactedSummaryChars: readPositiveInt(
      env,
      "RAKAZO_MAX_COMPACTED_SUMMARY_CHARS",
      DEFAULT_CONTEXT_BUDGETS.maxCompactedSummaryChars,
    ),
    historyWindowSize: readPositiveInt(
      env,
      "RAKAZO_HISTORY_WINDOW_SIZE",
      DEFAULT_CONTEXT_BUDGETS.historyWindowSize,
    ),
    compactionBatchSize: readPositiveInt(
      env,
      "RAKAZO_COMPACTION_BATCH_SIZE",
      DEFAULT_CONTEXT_BUDGETS.compactionBatchSize,
    ),
  };
}
