import { describe, expect, it } from "vitest";
import {
  formatStepDetailPreview,
  normalizeAskRecap,
  summarizeToolStepInput,
} from "./step-detail-summary.js";

describe("summarizeToolStepInput", () => {
  it("prefers command, path, url, and query fields as a single-line summary", () => {
    expect(summarizeToolStepInput({ command: "pnpm\n  test:unit" })).toBe("pnpm test:unit");
    expect(summarizeToolStepInput({ path: "/app/src/index.ts", content: "long" })).toBe(
      "/app/src/index.ts",
    );
    expect(summarizeToolStepInput({ url: "https://example.test/api" })).toBe(
      "https://example.test/api",
    );
    expect(summarizeToolStepInput({ query: "open bugs" })).toBe("open bugs");
  });

  it("truncates long summaries and falls back cleanly for other shapes", () => {
    const long = summarizeToolStepInput({ command: "a".repeat(200) }, 20);
    expect(long).toHaveLength(20);
    expect(long.endsWith("...")).toBe(true);
    expect(summarizeToolStepInput({ count: 3 })).toBe('{"count":3}');
    expect(summarizeToolStepInput(null)).toBe("");
  });
});

describe("formatStepDetailPreview", () => {
  it("reports truncation when detail text exceeds the preview limit", () => {
    expect(formatStepDetailPreview("ok", 10)).toEqual({ text: "ok", truncated: false });
    expect(formatStepDetailPreview("abcdefghijkl", 5)).toEqual({ text: "abcde", truncated: true });
  });
});

describe("normalizeAskRecap", () => {
  it("drops blank recaps and bounds long text", () => {
    expect(normalizeAskRecap(undefined)).toBeUndefined();
    expect(normalizeAskRecap("   ")).toBeUndefined();
    expect(normalizeAskRecap("  Fixed 2 tests; waiting to push. ")).toBe(
      "Fixed 2 tests; waiting to push.",
    );
    const capped = normalizeAskRecap("x".repeat(50), 10);
    expect(capped).toBe("xxxxxxx...");
  });
});
