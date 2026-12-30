import { describe, expect, it } from "vitest";
import { DEFAULT_CONTEXT_BUDGETS, resolveContextBudgets } from "./context-budget-config.js";

describe("resolveContextBudgets", () => {
  it("returns existing defaults when env vars are unset or blank", () => {
    expect(resolveContextBudgets({})).toEqual(DEFAULT_CONTEXT_BUDGETS);
    expect(
      resolveContextBudgets({
        RAKAZO_SHORT_HISTORY_MAX_TOKENS: "  ",
        RAKAZO_SNAPSHOT_RECENT_MESSAGES: "",
      }),
    ).toEqual(DEFAULT_CONTEXT_BUDGETS);
  });

  it("applies valid positive integer overrides", () => {
    expect(
      resolveContextBudgets({
        RAKAZO_SHORT_HISTORY_MAX_TOKENS: "32768",
        RAKAZO_SNAPSHOT_RECENT_MESSAGES: "12",
        RAKAZO_SNAPSHOT_CATALOG_MAX_ENTRIES: "128",
        RAKAZO_SNAPSHOT_CATALOG_MAX_BYTES: "16384",
        RAKAZO_MAX_COMPACTED_SUMMARY_CHARS: "12000",
        RAKAZO_HISTORY_WINDOW_SIZE: "40",
        RAKAZO_COMPACTION_BATCH_SIZE: "25",
      }),
    ).toEqual({
      shortHistoryMaxTokens: 32_768,
      snapshotRecentMessages: 12,
      snapshotCatalogMaxEntries: 128,
      snapshotCatalogMaxBytes: 16_384,
      maxCompactedSummaryChars: 12_000,
      historyWindowSize: 40,
      compactionBatchSize: 25,
    });
  });

  it("rejects non-integer, zero, negative, or non-numeric overrides", () => {
    expect(() => resolveContextBudgets({ RAKAZO_SHORT_HISTORY_MAX_TOKENS: "0" })).toThrow(
      /RAKAZO_SHORT_HISTORY_MAX_TOKENS/,
    );
    expect(() => resolveContextBudgets({ RAKAZO_SNAPSHOT_RECENT_MESSAGES: "-4" })).toThrow(
      /RAKAZO_SNAPSHOT_RECENT_MESSAGES/,
    );
    expect(() => resolveContextBudgets({ RAKAZO_HISTORY_WINDOW_SIZE: "10.5" })).toThrow(
      /RAKAZO_HISTORY_WINDOW_SIZE/,
    );
    expect(() => resolveContextBudgets({ RAKAZO_COMPACTION_BATCH_SIZE: "abc" })).toThrow(
      /RAKAZO_COMPACTION_BATCH_SIZE/,
    );
  });
});
