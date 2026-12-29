import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  estimateIntegrationSuiteWeight,
  estimateSpecWeight,
  packShardSpecs,
  parseShard,
  readPrSmokeSpecs,
  selectBalancedE2eShard,
  selectBalancedIntegrationShard,
  toPlaywrightSpecFilter,
} from "./e2e-shards.js";

describe("e2e balanced sharding", () => {
  it("parses valid shards and rejects out-of-range inputs", () => {
    expect(parseShard("3/6")).toEqual({ index: 3, total: 6 });
    expect(parseShard("0/6")).toBeNull();
    expect(parseShard("7/6")).toBeNull();
    expect(parseShard("bad")).toBeNull();
  });

  it("assigns every spec to exactly one shard and balances heavy specs across buckets", () => {
    const specs = [
      { file: "a/heavy-1.spec.ts", weight: 100 },
      { file: "a/heavy-2.spec.ts", weight: 95 },
      { file: "a/heavy-3.spec.ts", weight: 90 },
      { file: "b/light-1.spec.ts", weight: 10 },
      { file: "b/light-2.spec.ts", weight: 10 },
      { file: "b/light-3.spec.ts", weight: 10 },
    ];
    const shards = [1, 2, 3].map((i) => packShardSpecs(specs, i, 3));
    const flattened = shards.flat().sort();
    expect(flattened).toEqual(specs.map((s) => s.file).sort());
    // Each shard gets one heavy spec instead of clustering all three in shard 1.
    for (const shard of shards) {
      expect(shard.filter((f) => f.includes("heavy"))).toHaveLength(1);
    }
  });

  it("anchors spec filters so root filenames do not match nested suffix look-alikes", () => {
    const rootGallery = new RegExp(toPlaywrightSpecFilter("gallery.spec.ts"));
    expect(rootGallery.test("/repo/apps/web/e2e/gallery.spec.ts")).toBe(true);
    expect(rootGallery.test("C:\\repo\\apps\\web\\e2e\\gallery.spec.ts")).toBe(true);
    expect(rootGallery.test("/repo/apps/web/e2e/chat/image-gallery.spec.ts")).toBe(false);
    expect(rootGallery.test("/repo/apps/web/e2e/pages/page-gallery.spec.ts")).toBe(false);
  });

  it("weights browser-heavy specs higher than short in-process specs", () => {
    const heavy = Array.from({ length: 20 }, () => 'await page.click("button");').join("\n");
    const light = "expect(200).toBe(200);";
    expect(estimateSpecWeight(heavy)).toBeGreaterThan(estimateSpecWeight(light) * 5);
  });

  it("weights serial specs higher because they cannot parallelize across shard workers", () => {
    const parallel = [
      'test("first", async ({ page }) => { await signup(page); await page.click("button"); });',
      'test("second", async ({ page }) => { await signup(page); await page.click("button"); });',
    ].join("\n");
    const serial = `test.describe.configure({ mode: "serial" });\n${parallel}`;
    expect(estimateSpecWeight(serial)).toBeGreaterThan(estimateSpecWeight(parallel) * 1.5);
  });

  it("accounts for repeated calls to file-local async helpers", () => {
    const singleCall = [
      "async function setupChat(page) { await signup(page); await completeOnboarding(page); }",
      'test("one", async ({ page }) => { await setupChat(page); });',
    ].join("\n");
    const multiCall = [
      singleCall,
      'test("two", async ({ page }) => { await setupChat(page); });',
      'test("three", async ({ page }) => { await setupChat(page); });',
    ].join("\n");
    expect(estimateSpecWeight(multiCall) - estimateSpecWeight(singleCall)).toBeGreaterThan(60);
  });

  it("balances integration suites by test count and length and falls back when fewer suites than shards", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "integration-shards-"));
    try {
      const files = [
        "a-light.test.ts",
        "b-light.test.ts",
        "z-heavy-1.test.ts",
        "z-heavy-2.test.ts",
      ];
      writeFileSync(path.join(dir, "a-light.test.ts"), 'it("one", () => {});\n');
      writeFileSync(path.join(dir, "b-light.test.ts"), 'it("one", () => {});\n');
      const heavySource = Array.from({ length: 30 }, (_, i) => `it("case ${i}", () => {});`).join(
        "\n",
      );
      writeFileSync(path.join(dir, "z-heavy-1.test.ts"), heavySource);
      writeFileSync(path.join(dir, "z-heavy-2.test.ts"), heavySource);

      expect(estimateIntegrationSuiteWeight(heavySource)).toBeGreaterThan(
        estimateIntegrationSuiteWeight('it("one", () => {});\n') * 10,
      );

      const shard1 = selectBalancedIntegrationShard(files, "1/2", dir);
      const shard2 = selectBalancedIntegrationShard(files, "2/2", dir);
      expect(shard1).not.toBeNull();
      expect(shard2).not.toBeNull();
      expect([...shard1!, ...shard2!].sort()).toEqual(files);
      expect(shard1!.filter((f) => f.includes("heavy"))).toHaveLength(1);
      expect(shard2!.filter((f) => f.includes("heavy"))).toHaveLength(1);
      expect(selectBalancedIntegrationShard(["a-light.test.ts"], "1/2", dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads PR_SMOKE_SPECS directly when E2E_SKIP_NIGHTLY is set without running playwright --list", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "e2e-smoke-shards-"));
    try {
      mkdirSync(path.join(dir, "e2e", "chat"), { recursive: true });
      writeFileSync(
        path.join(dir, "playwright.config.ts"),
        `export const PR_SMOKE_SPECS = [\n  "golden.spec.ts",\n  "chat/a.spec.ts",\n  "chat/b.spec.ts",\n  "chat/c.spec.ts",\n];\n`,
      );
      const heavy = Array.from({ length: 10 }, () => 'await page.click("button");').join("\n");
      writeFileSync(path.join(dir, "e2e", "golden.spec.ts"), heavy);
      writeFileSync(path.join(dir, "e2e", "chat", "a.spec.ts"), heavy);
      writeFileSync(path.join(dir, "e2e", "chat", "b.spec.ts"), 'test("b", () => {});');
      writeFileSync(path.join(dir, "e2e", "chat", "c.spec.ts"), 'test("c", () => {});');

      expect(readPrSmokeSpecs(dir)).toEqual([
        "golden.spec.ts",
        "chat/a.spec.ts",
        "chat/b.spec.ts",
        "chat/c.spec.ts",
      ]);

      const shard1 = await selectBalancedE2eShard("1/2", { E2E_SKIP_NIGHTLY: "1" }, dir);
      const shard2 = await selectBalancedE2eShard("2/2", { E2E_SKIP_NIGHTLY: "1" }, dir);
      expect(shard1).not.toBeNull();
      expect(shard2).not.toBeNull();
      expect([...shard1!, ...shard2!].sort()).toEqual(
        ["golden.spec.ts", "chat/a.spec.ts", "chat/b.spec.ts", "chat/c.spec.ts"]
          .map(toPlaywrightSpecFilter)
          .sort(),
      );
      expect(shard1).toHaveLength(2);
      expect(shard2).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
