import { describe, expect, it } from "vitest";
import type { ProductChangelogEntry } from "./product-changelog.js";
import { mergeDismissedChangelogIds, visibleProductChangelogEntries } from "./product-changelog.js";

const SAMPLE_GRAPHIC = { viewBox: "0 0 100 40", nodes: [] } as const;

function entry(overrides: Partial<ProductChangelogEntry> & { id: string; publishedAt: string }) {
  return {
    title: overrides.id,
    summary: "Summary",
    graphic: SAMPLE_GRAPHIC,
    ...overrides,
  };
}

describe("visibleProductChangelogEntries", () => {
  it("filters dismissed items, platform mismatches, and entries older than account creation", () => {
    const entries = [
      entry({ id: "old", publishedAt: "2026-11-01T00:00:00Z" }),
      entry({ id: "dismissed", publishedAt: "2026-12-10T00:00:00Z" }),
      entry({ id: "mobile-only", publishedAt: "2026-12-11T00:00:00Z", platforms: ["mobile"] }),
      entry({ id: "first", publishedAt: "2026-12-12T00:00:00Z" }),
      entry({ id: "newest", publishedAt: "2026-12-14T00:00:00Z", platforms: ["web", "desktop"] }),
    ];

    const visible = visibleProductChangelogEntries({
      entries,
      dismissedIds: ["dismissed"],
      accountCreatedAt: "2026-12-01T00:00:00Z",
      platform: "web",
    });

    expect(visible.map((e) => e.id)).toEqual(["newest", "first"]);
  });

  it("caps the returned list to maxCount newest entries", () => {
    const entries = Array.from({ length: 6 }, (_, index) =>
      entry({
        id: `entry-${index}`,
        publishedAt: `2026-12-0${index + 4}T00:00:00Z`,
      }),
    );

    const visible = visibleProductChangelogEntries({
      entries,
      dismissedIds: [],
      accountCreatedAt: "2026-01-01T00:00:00Z",
      platform: "mobile",
      maxCount: 3,
    });

    expect(visible.map((e) => e.id)).toEqual(["entry-5", "entry-4", "entry-3"]);
  });
});

describe("mergeDismissedChangelogIds", () => {
  it("appends only new known ids while preserving order and capping length", () => {
    expect(mergeDismissedChangelogIds(["a", "b"], ["b", "c", "a", "d"])).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
    expect(mergeDismissedChangelogIds(["a"], ["b", "unknown"], new Set(["a", "b"]))).toEqual([
      "a",
      "b",
    ]);
    const existing = Array.from({ length: 200 }, (_, i) => `id-${i}`);
    const merged = mergeDismissedChangelogIds(existing, ["new-id"]);
    expect(merged).toHaveLength(200);
    expect(merged.at(-1)).toBe("new-id");
  });
});
