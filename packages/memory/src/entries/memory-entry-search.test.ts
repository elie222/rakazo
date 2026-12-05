import { MEMORY_INDEX_PATH } from "@rakazo/contracts";
import { expectLinearTime } from "@rakazo/contracts/test-timing";
import { describe, expect, it } from "vitest";
import { IMPORTANCE_VALUES } from "./memory-entry-scoring.js";
import { buildColdTopicDirectory, searchMemoryEntries } from "./memory-entry-search.js";
import type { MemoryEntryRecord } from "./types.js";

function makeEntry(overrides: Partial<MemoryEntryRecord> = {}): MemoryEntryRecord {
  const createdAt = overrides.createdAt ?? new Date("2026-06-01T00:00:00Z");
  return {
    id: overrides.id ?? "e1",
    spaceId: overrides.spaceId ?? "space-1",
    userId: "user-1",
    botId: overrides.scope === "user" ? null : (overrides.botId ?? "bot-1"),
    scope: overrides.scope ?? "bot",
    documentPath: overrides.documentPath ?? MEMORY_INDEX_PATH,
    authorBotId: overrides.authorBotId ?? null,
    kind: overrides.kind ?? "profile",
    tier: overrides.tier ?? "cold",
    shortId: overrides.shortId ?? "b1",
    topic: overrides.topic ?? "General",
    content: overrides.content ?? "Fact",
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

describe("buildColdTopicDirectory", () => {
  it("returns empty list when cold+archived non-superseded entries count is 0", () => {
    const entries = [
      makeEntry({ id: "hot-1", tier: "hot", topic: "Personal" }),
      makeEntry({ id: "sup-1", tier: "archived", topic: "Old", supersededById: "hot-1" }),
    ];
    expect(buildColdTopicDirectory(entries)).toEqual({ coldTopics: [], totalColdCount: 0 });
  });

  it("sorts by count DESC then topic ASC, keeps top 5 and folds rest into Other", () => {
    const topics = [
      ["Ops", 5],
      ["Finance", 5],
      ["Compliance", 3],
      ["Fleet", 2],
      ["Admin", 2],
      ["HR", 1],
      ["Legal", 1],
    ] as const;

    const entries: MemoryEntryRecord[] = [];
    let idx = 0;
    for (const [topic, count] of topics) {
      for (let i = 0; i < count; i += 1) {
        idx += 1;
        entries.push(
          makeEntry({ id: `e-${idx}`, topic, tier: idx % 2 === 0 ? "archived" : "cold" }),
        );
      }
    }

    expect(buildColdTopicDirectory(entries)).toEqual({
      coldTopics: [
        { topic: "Finance", count: 5 },
        { topic: "Ops", count: 5 },
        { topic: "Compliance", count: 3 },
        { topic: "Admin", count: 2 },
        { topic: "Fleet", count: 2 },
        { topic: "Other", count: 2 },
      ],
      totalColdCount: 19,
    });
  });
});

describe("searchMemoryEntries", () => {
  const sampleEntries: MemoryEntryRecord[] = [
    makeEntry({
      id: "e-rail",
      shortId: "b10",
      topic: "Carrier & Fleet",
      content: "Nordic Rail portal NR-8841-PT uses PO prefix HLV-.",
    }),
    makeEntry({
      id: "e-pharma",
      shortId: "b11",
      topic: "Cold-Chain Compliance",
      content: "Send Brisa Pharma weekly log to qa@brisa-pharma.example with code VF-2026-Q3.",
      importance: IMPORTANCE_VALUES.critical,
    }),
    makeEntry({
      id: "e-pharma-rule",
      shortId: "b12",
      topic: "Cold-Chain Compliance",
      content: "Flag any carrier with more than one 2-8 C excursion in a week.",
      importance: IMPORTANCE_VALUES.normal,
    }),
    makeEntry({
      id: "e-cjk",
      shortId: "b13",
      topic: "个人偏好",
      content: "女儿Mia对花生和树坚果严重过敏，绝不能推荐含花生的餐厅。",
    }),
    makeEntry({
      id: "e-archived",
      shortId: "b14",
      tier: "archived",
      expiresAt: "2026-04-01",
      topic: "Finance",
      content: "Temporary Q1 freight surcharge VF-2026-Q1 ended.",
    }),
    makeEntry({
      id: "e-shared",
      shortId: "s1",
      scope: "user",
      topic: "Finance",
      content: "Invoices over 500 EUR need dana@northpine.example approval.",
    }),
    makeEntry({
      id: "e-other-bot",
      shortId: "b1",
      botId: "bot-2",
      topic: "Secret",
      content: "Other bot private secret NR-8841-PT.",
    }),
    makeEntry({
      id: "e-superseded",
      shortId: "b2",
      tier: "archived",
      supersededById: "e-rail",
      topic: "Carrier & Fleet",
      content: "Old Nordic Rail portal NR-8841-PT.",
    }),
  ];

  it("enforces bot/space permission boundary and excludes superseded entries by default", () => {
    const res = searchMemoryEntries(sampleEntries, {
      spaceId: "space-1",
      botId: "bot-1",
      query: "NR-8841-PT",
    });
    expect(res.hits.map((hit) => hit.entry.id)).toEqual(["e-rail"]);
  });

  it("supports mode 1 (topic-only whole-topic retrieval, case-insensitive)", () => {
    const res = searchMemoryEntries(sampleEntries, {
      spaceId: "space-1",
      botId: "bot-1",
      topic: "cold-chain",
    });
    expect(res.hits.map((hit) => hit.entry.id)).toEqual(["e-pharma", "e-pharma-rule"]);
  });

  it("supports mode 2 (bilingual EN/CJK + exact code/email scoring + archived flag)", () => {
    const codeRes = searchMemoryEntries(sampleEntries, {
      spaceId: "space-1",
      botId: "bot-1",
      query: "qa@brisa-pharma.example VF-2026-Q3",
    });
    expect(codeRes.hits[0]?.entry.id).toBe("e-pharma");

    const cjkRes = searchMemoryEntries(sampleEntries, {
      spaceId: "space-1",
      botId: "bot-1",
      query: "花生过敏",
    });
    expect(cjkRes.hits.map((hit) => hit.entry.id)).toEqual(["e-cjk"]);

    const archivedRes = searchMemoryEntries(sampleEntries, {
      spaceId: "space-1",
      botId: "bot-1",
      query: "VF-2026-Q1",
    });
    expect(archivedRes.hits).toHaveLength(1);
    expect(archivedRes.hits[0]).toMatchObject({
      archived: true,
      expiresAt: "2026-04-01",
    });
  });

  it("supports mode 3 (topic + query: query hits first, supplemented by remaining topic rules)", () => {
    const res = searchMemoryEntries(sampleEntries, {
      spaceId: "space-1",
      botId: "bot-1",
      topic: "Cold-Chain Compliance",
      query: "excursion",
    });
    expect(res.hits.map((hit) => hit.entry.id)).toEqual(["e-pharma-rule", "e-pharma"]);
  });

  it("supports mode 4 (empty query & topic returns cold directory only)", () => {
    const res = searchMemoryEntries(sampleEntries, {
      spaceId: "space-1",
      botId: "bot-1",
    });
    expect(res.hits).toEqual([]);
    expect(res.totalColdCount).toBe(6);
    expect(res.coldTopics.length).toBeGreaterThan(0);
  });

  it("extracts identifiers and scores degenerate queries in linear time", () => {
    const punctuatedEmail = searchMemoryEntries(sampleEntries, {
      spaceId: "space-1",
      botId: "bot-1",
      query: "Contact qa@brisa-pharma.example. for VF-2026-Q3 or NR-8841-PT.",
    });
    expect(punctuatedEmail.hits.slice(0, 2).map((hit) => hit.entry.id)).toEqual([
      "e-pharma",
      "e-rail",
    ]);

    expectLinearTime(() => {
      searchMemoryEntries(sampleEntries, {
        spaceId: "space-1",
        botId: "bot-1",
        query: "%".repeat(50_000),
      });
      searchMemoryEntries(sampleEntries, {
        spaceId: "space-1",
        botId: "bot-1",
        query: "a".repeat(50_000),
      });
    });
  });

  it("expands folded Other topic queries and avoids colliding with a real Other topic", () => {
    const seed = [
      ...["Finance", "Ops", "Compliance", "Admin", "Fleet"].flatMap((topic, idx) => [
        makeEntry({ id: `top-${idx}-1`, topic, content: `${topic} rule 1` }),
        makeEntry({ id: `top-${idx}-2`, topic, content: `${topic} rule 2` }),
      ]),
      makeEntry({ id: "tail-hr", topic: "HR", content: "Onboarding handbook" }),
      makeEntry({ id: "tail-legal", topic: "Legal", content: "Sign MSA before dispatch" }),
      makeEntry({
        id: "tail-legal-old",
        topic: "Legal",
        tier: "archived",
        supersededById: "tail-legal",
        content: "Old MSA clause",
      }),
    ];

    const folded = searchMemoryEntries(seed, {
      spaceId: "space-1",
      botId: "bot-1",
      topic: "Other",
    });
    expect(folded.hits.map((hit) => hit.entry.id).sort()).toEqual(["tail-hr", "tail-legal"]);

    const foldedWithSuperseded = searchMemoryEntries(seed, {
      spaceId: "space-1",
      botId: "bot-1",
      topic: "Other",
      includeSuperseded: true,
    });
    expect(foldedWithSuperseded.hits.map((hit) => hit.entry.id).sort()).toEqual([
      "tail-hr",
      "tail-legal",
      "tail-legal-old",
    ]);

    const foldedWithQuery = searchMemoryEntries(seed, {
      spaceId: "space-1",
      botId: "bot-1",
      topic: "Other",
      query: "MSA",
    });
    expect(foldedWithQuery.hits[0]?.entry.id).toBe("tail-legal");

    const withRealOther = [
      ...["Finance", "Ops", "Compliance", "Admin"].flatMap((topic, idx) => [
        makeEntry({ id: `other-top-${idx}-1`, topic, content: `${topic} rule 1` }),
        makeEntry({ id: `other-top-${idx}-2`, topic, content: `${topic} rule 2` }),
      ]),
      makeEntry({ id: "real-other-1", topic: "Other", content: "Real other note 1" }),
      makeEntry({ id: "real-other-2", topic: "Other", content: "Real other note 2" }),
      makeEntry({ id: "real-other-3", topic: "Other", content: "Real other note 3" }),
      makeEntry({ id: "tail-hr", topic: "HR", content: "Onboarding handbook" }),
      makeEntry({ id: "tail-legal", topic: "Legal", content: "Sign MSA before dispatch" }),
    ];
    const dir = buildColdTopicDirectory(withRealOther);
    expect(dir.coldTopics.some((item) => item.topic === "Other" && item.count === 3)).toBe(true);
    expect(dir.coldTopics.some((item) => item.topic === "Other topics" && item.count === 2)).toBe(
      true,
    );

    const realRes = searchMemoryEntries(withRealOther, {
      spaceId: "space-1",
      botId: "bot-1",
      topic: "Other",
    });
    expect(realRes.hits.map((hit) => hit.entry.id).sort()).toEqual([
      "real-other-1",
      "real-other-2",
      "real-other-3",
    ]);

    const overflowRes = searchMemoryEntries(withRealOther, {
      spaceId: "space-1",
      botId: "bot-1",
      topic: "Other topics",
    });
    expect(overflowRes.hits.map((hit) => hit.entry.id).sort()).toEqual(["tail-hr", "tail-legal"]);
  });
});
