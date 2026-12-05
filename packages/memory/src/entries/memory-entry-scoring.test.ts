import { MEMORY_INDEX_PATH } from "@rakazo/contracts";
import { byteLength } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import {
  findExpiredEntries,
  IMPORTANCE_VALUES,
  partitionBotLogEntries,
  scoreBotLogEntry,
  selectL1OverflowDemotions,
  sieveDreamingCandidates,
} from "./memory-entry-scoring.js";
import type { MemoryEntryRecord } from "./types.js";

function makeEntry(overrides: Partial<MemoryEntryRecord> = {}): MemoryEntryRecord {
  const createdAt = overrides.createdAt ?? new Date("2026-06-01T00:00:00Z");
  return {
    id: overrides.id ?? "entry-1",
    spaceId: "space-1",
    userId: "user-1",
    botId: overrides.scope === "user" ? null : (overrides.botId ?? "bot-1"),
    scope: overrides.scope ?? "bot",
    documentPath: overrides.documentPath ?? MEMORY_INDEX_PATH,
    authorBotId: overrides.authorBotId ?? null,
    kind: overrides.kind ?? "profile",
    tier: overrides.tier ?? "hot",
    shortId: overrides.shortId ?? "b1",
    topic: overrides.topic ?? "General",
    content: overrides.content ?? "Fact content.",
    savedDate: overrides.savedDate ?? "2026-06-01",
    expiresAt: overrides.expiresAt ?? null,
    endsWhen: overrides.endsWhen ?? null,
    importance: overrides.importance ?? IMPORTANCE_VALUES.normal,
    hitCount: overrides.hitCount ?? 0,
    lastUsedAt: overrides.lastUsedAt ?? null,
    supersededById: overrides.supersededById ?? null,
    sourceRunId: null,
    sourceThreadId: null,
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
  };
}

describe("findExpiredEntries", () => {
  it("flags active non-superseded entries whose expiresAt < endedBefore", () => {
    const entries = [
      makeEntry({ id: "expired", expiresAt: "2026-06-10" }),
      makeEntry({ id: "today", expiresAt: "2026-06-11" }),
      makeEntry({ id: "already-archived", expiresAt: "2026-06-01", tier: "archived" }),
      makeEntry({ id: "superseded", expiresAt: "2026-06-01", supersededById: "newer" }),
    ];
    expect(findExpiredEntries(entries, "2026-06-11").map((e) => e.id)).toEqual(["expired"]);
  });
});

describe("partitionBotLogEntries (L2 half-life & caps)", () => {
  it("decays log importance with a 14-day half-life", () => {
    const entry = makeEntry({
      kind: "log",
      documentPath: "LOG.md",
      importance: 60,
      savedDate: "2026-06-01",
    });
    expect(scoreBotLogEntry(entry, new Date("2026-06-01T00:00:00Z"))).toBeCloseTo(60, 5);
    expect(scoreBotLogEntry(entry, new Date("2026-06-15T00:00:00Z"))).toBeCloseTo(30, 5);
    expect(scoreBotLogEntry(entry, new Date("2026-06-29T00:00:00Z"))).toBeCloseTo(15, 5);
  });

  it("keeps at most 25 entries AND <= 3072 UTF-8 bytes in hot Bot L2", () => {
    const now = new Date("2026-07-01T00:00:00Z");
    const entries: MemoryEntryRecord[] = [];
    for (let i = 1; i <= 30; i += 1) {
      entries.push(
        makeEntry({
          id: `log-${i}`,
          shortId: `b${i}`,
          kind: "log",
          documentPath: "LOG.md",
          savedDate: i <= 25 ? "2026-06-30" : "2026-06-01",
          createdAt: new Date(Date.UTC(2026, 5, i)),
          content: `Dispatch update ${i} completed.`,
        }),
      );
    }

    const result = partitionBotLogEntries(entries, { now });
    expect(result.hot).toHaveLength(25);
    expect(result.cold).toHaveLength(5);
    expect(result.demoted.map((e) => e.id)).toEqual([
      "log-26",
      "log-27",
      "log-28",
      "log-29",
      "log-30",
    ]);

    // Also enforce byte cap when entries are large (including multi-byte CJK).
    const cjkEntries = Array.from({ length: 12 }, (_, idx) =>
      makeEntry({
        id: `cjk-${idx}`,
        shortId: `b${idx + 1}`,
        kind: "log",
        documentPath: "LOG.md",
        savedDate: "2026-07-01",
        createdAt: new Date(Date.UTC(2026, 6, 1, idx)),
        content: `中文物流记录第${idx + 1}条：${"重要运输备注".repeat(25)}`,
      }),
    );
    const cjkResult = partitionBotLogEntries(cjkEntries, { now });
    const hotBytes = cjkResult.hot.reduce((sum, e) => sum + byteLength(e.content) + 20, 0);
    expect(hotBytes).toBeLessThanOrEqual(3072);
    expect(cjkResult.hot.length).toBeLessThan(12);
    expect(cjkResult.cold.length).toBeGreaterThan(0);
  });
});

describe("selectL1OverflowDemotions", () => {
  it("evicts low -> normal, lowest hitCount, oldest lastUsedAt, oldest createdAt and protects critical", () => {
    const entries = [
      makeEntry({
        id: "critical-old",
        shortId: "b1",
        importance: IMPORTANCE_VALUES.critical,
        hitCount: 0,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        content: "Critical peanut allergy rule. ".repeat(4),
      }),
      makeEntry({
        id: "low-used",
        shortId: "b2",
        importance: IMPORTANCE_VALUES.low,
        hitCount: 3,
        lastUsedAt: new Date("2026-06-10T00:00:00Z"),
        createdAt: new Date("2026-02-01T00:00:00Z"),
        content: "Low importance but used rule. ".repeat(4),
      }),
      makeEntry({
        id: "low-unused",
        shortId: "b3",
        importance: IMPORTANCE_VALUES.low,
        hitCount: 0,
        createdAt: new Date("2026-03-01T00:00:00Z"),
        content: "Low importance unused rule. ".repeat(4),
      }),
      makeEntry({
        id: "normal-old",
        shortId: "b4",
        importance: IMPORTANCE_VALUES.normal,
        hitCount: 0,
        createdAt: new Date("2026-02-01T00:00:00Z"),
        content: "Normal old unused rule. ".repeat(4),
      }),
    ];

    // Tight cap forces eviction of low-unused first, then low-used, while critical stays hot.
    const result = selectL1OverflowDemotions(entries, { maxBytes: 300 });
    expect(result.demoted[0]?.id).toBe("low-unused");
    expect(result.demoted[1]?.id).toBe("low-used");
    expect(result.hot.some((e) => e.id === "critical-old")).toBe(true);
    expect(result.demoted.some((e) => e.id === "critical-old")).toBe(false);
  });

  it("protects legacy oversized documents against forced shrinkage while shedding only net growth", () => {
    const entries = Array.from({ length: 6 }, (_, i) =>
      makeEntry({
        id: `legacy-${i}`,
        shortId: `b${i + 1}`,
        createdAt: new Date(Date.UTC(2026, 0, i + 1)),
        content: `Legacy fact ${i + 1}: ${"x".repeat(120)}`,
      }),
    );

    // prevBytes = 900 (> maxBytes 400). Shrinking to 850 must demote nothing.
    const shrunk = selectL1OverflowDemotions(entries.slice(0, 5), {
      maxBytes: 400,
      prevBytes: 900,
    });
    expect(shrunk.demoted).toHaveLength(0);

    // Net growth above prevBytes=600 only sheds down to <= 600, not down to 400.
    const grown = selectL1OverflowDemotions(entries, {
      maxBytes: 400,
      prevBytes: 600,
    });
    expect(grown.demoted.length).toBeGreaterThan(0);
    expect(grown.bytes).toBeLessThanOrEqual(600);
    expect(grown.bytes).toBeGreaterThan(400);
  });
});

describe("sieveDreamingCandidates", () => {
  it("produces pure expired, demoteToCold, and promoteToHot candidate lists", () => {
    const now = new Date("2026-07-15T00:00:00Z");
    const entries = [
      makeEntry({ id: "exp", expiresAt: "2026-07-01" }),
      makeEntry({
        id: "stale-low",
        importance: IMPORTANCE_VALUES.low,
        hitCount: 0,
        createdAt: new Date("2026-05-01T00:00:00Z"),
      }),
      makeEntry({
        id: "cold-hot-hit",
        tier: "cold",
        hitCount: 4,
        lastUsedAt: new Date("2026-07-14T00:00:00Z"),
      }),
    ];

    const candidates = sieveDreamingCandidates(entries, { now });
    expect(candidates.expired.map((e) => e.id)).toEqual(["exp"]);
    expect(candidates.demoteToCold.map((e) => e.id)).toEqual(["stale-low"]);
    expect(candidates.promoteToHot.map((e) => e.id)).toEqual(["cold-hot-hit"]);
  });
});
