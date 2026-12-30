import { describe, expect, it } from "vitest";
import {
  collapseRepeatedLines,
  digestToolOutput,
  stripAnsiAndProgress,
} from "./tool-output-digest.js";

describe("stripAnsiAndProgress", () => {
  it("strips ANSI colors and keeps the last carriage-return progress frame", () => {
    const raw = "\u001b[32mPASS\u001b[0m\n10%\r50%\r100% done";
    expect(stripAnsiAndProgress(raw)).toBe("PASS\n100% done");
  });
});

describe("collapseRepeatedLines", () => {
  it("collapses runs of 3 or more identical lines", () => {
    const result = collapseRepeatedLines(["ok", "warn", "warn", "warn", "warn", "done"]);
    expect(result.collapsedCount).toBe(3);
    expect(result.lines).toEqual(["ok", "warn (repeated 4 times)", "done"]);
  });
});

describe("digestToolOutput", () => {
  it("summarizes large JSON arrays while preserving structure and sample items", () => {
    const payload = JSON.stringify({
      items: Array.from({ length: 120 }, (_, i) => ({ id: i, name: `item-${i}`, active: true })),
    });
    const result = digestToolOutput(payload, { minCharsToDigest: 500, maxDigestChars: 2_000 });
    expect(result.applied).toBe(true);
    expect(result.kind).toBe("json");
    expect(result.digestChars).toBeLessThan(result.originalChars);
    expect(result.text).toContain("117 more items");
    expect(result.text).toContain("read_tool_result");
  });

  it("digests long build/test logs keeping errors and summary lines", () => {
    const noise = Array.from({ length: 200 }, (_, i) => `compiling module_${i}.ts ... ok`);
    const raw = [
      "Starting build",
      ...noise,
      "FAIL packages/core/src/example.test.ts",
      "AssertionError: expected 1 to be 2",
      "Tests 1 failed | 199 passed (200)",
    ].join("\n");
    const result = digestToolOutput(raw, { minCharsToDigest: 500, maxDigestChars: 2_000 });
    expect(result.applied).toBe(true);
    expect(result.kind).toBe("log");
    expect(result.text).toContain("FAIL packages/core/src/example.test.ts");
    expect(result.text).toContain("AssertionError: expected 1 to be 2");
    expect(result.text).toContain("Tests 1 failed | 199 passed (200)");
    expect(result.text).toContain("lines omitted");
  });

  it("respects enabled: false and leaves short outputs unchanged", () => {
    const short = "all good";
    expect(digestToolOutput(short)).toEqual({
      applied: false,
      kind: "none",
      text: short,
      originalChars: short.length,
      digestChars: short.length,
    });
    const long = "x".repeat(5_000);
    expect(digestToolOutput(long, { enabled: false }).applied).toBe(false);
  });
});
