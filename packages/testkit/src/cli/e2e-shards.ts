import { readFileSync } from "node:fs";
import path from "node:path";
import { capturePnpm } from "./process.js";

const BROWSER_INTERACTION = /\b(?:goto|click|fill|press|type|waitFor|expect)\s*\(/g;
const TEST_CASE = /\btest\s*\(/g;
const INTEGRATION_TEST_CASE =
  /\b(?:it|test)(?:\.(?:each|for|concurrent|sequential|skipIf|runIf))*\s*\(/g;
const CHILD_PROCESS_IMPORT = /node:child_process/;
const MULTI_STEP_HELPER =
  /\b(?:signup|completeOnboarding|openUserSettings|openEmailSignIn|openBotPanel|createBot|createNamedBot|sendMessage|sendComposerMessage|reload|captureScreenshot)\s*\(/g;
const SUBMIT_ACTION = /press\(\s*["']Enter["']\s*\)/g;
const SERIAL_MODE = /\bmode\s*:\s*["']serial["']|\btest\.describe\.serial\b/;
const LOCAL_ASYNC_HELPER = /\basync\s+function\s+([A-Za-z_]\w*)\s*\(/g;
const SERIAL_SPEC_MULTIPLIER = 1.8;

type WeightedSpec = {
  file: string;
  weight: number;
};

export function parseShard(shard: string): { index: number; total: number } | null {
  const match = /^(\d+)\/(\d+)$/.exec(shard.trim());
  if (!match) return null;
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (
    !Number.isInteger(index) ||
    !Number.isInteger(total) ||
    total < 1 ||
    index < 1 ||
    index > total
  ) {
    return null;
  }
  return { index, total };
}

function countRepeatedLocalHelperCalls(source: string): number {
  let extra = 0;
  for (const match of source.matchAll(LOCAL_ASYNC_HELPER)) {
    const fnName = match[1]!;
    // Subtract 1 for the function declaration itself; count calls beyond the first invocation.
    const calls = (source.match(new RegExp(`\\b${fnName}\\s*\\(`, "g"))?.length ?? 1) - 1;
    if (calls > 1) extra += calls - 1;
  }
  return extra;
}

/**
 * Estimates relative runtime of an E2E spec from test count, multi-step helpers, repeated
 * file-local async helpers, browser interactions, serial execution, and size so heavy or
 * non-parallelizable specs do not pile onto one shard.
 */
export function estimateSpecWeight(source: string): number {
  const tests = source.match(TEST_CASE)?.length ?? 0;
  const helpers = source.match(MULTI_STEP_HELPER)?.length ?? 0;
  const submits = source.match(SUBMIT_ACTION)?.length ?? 0;
  const localHelperCalls = countRepeatedLocalHelperCalls(source);
  const interactions = source.match(BROWSER_INTERACTION)?.length ?? 0;
  const lines = source.split("\n").length;
  const base =
    tests * 15 +
    helpers * 15 +
    submits * 20 +
    localHelperCalls * 30 +
    interactions +
    Math.ceil(lines / 30);
  const adjusted = SERIAL_MODE.test(source) ? Math.round(base * SERIAL_SPEC_MULTIPLIER) : base;
  return Math.max(1, adjusted);
}

/**
 * Deterministic Longest-Processing-Time-first bin packing across `total` shards.
 * Every shard runs the same sort and assignment, so every spec lands on exactly one shard.
 */
export function packShardSpecs(
  specs: readonly WeightedSpec[],
  index: number,
  total: number,
): string[] {
  const sorted = [...specs].sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));
  const loads = Array.from({ length: total }, () => 0);
  const buckets: string[][] = Array.from({ length: total }, () => []);

  for (const spec of sorted) {
    let best = 0;
    for (let i = 1; i < total; i += 1) {
      if (loads[i]! < loads[best]!) best = i;
    }
    buckets[best]!.push(spec.file);
    loads[best]! += spec.weight;
  }

  return buckets[index - 1]!.sort();
}

type PlaywrightListSuite = {
  file?: string;
  suites?: PlaywrightListSuite[];
  specs?: Array<{ file?: string }>;
};

function collectListedFiles(suite: PlaywrightListSuite, out: Set<string>) {
  for (const spec of suite.specs ?? []) {
    if (spec.file) out.add(spec.file);
  }
  for (const child of suite.suites ?? []) {
    collectListedFiles(child, out);
  }
}

export function toPlaywrightSpecFilter(file: string): string {
  const escaped = file
    .replace(/\\/g, "/")
    .split("/")
    .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[/\\\\]");
  return `(?:^|[/\\\\])e2e[/\\\\]${escaped}$`;
}

export function readPrSmokeSpecs(webDir: string): string[] | null {
  const configPath = path.join(webDir, "playwright.config.ts");
  let source: string;
  try {
    source = readFileSync(configPath, "utf8");
  } catch {
    return null;
  }
  const match = /\bexport\s+const\s+PR_SMOKE_SPECS\b[^=]*=\s*\[([\s\S]*?)\]/.exec(source);
  if (!match) return null;
  const specs = [...match[1]!.matchAll(/["']([^"']+)["']/g)].map(([, spec]) => spec!);
  return specs.length > 0 ? specs : null;
}

/**
 * Balances active E2E spec files across `shard`. On PR smoke runs (`E2E_SKIP_NIGHTLY`), reads
 * `PR_SMOKE_SPECS` directly from `playwright.config.ts` to skip the `playwright test --list`
 * subprocess; nightly runs still query Playwright so `testIgnore` and `grepInvert` stay in sync.
 */
export async function selectBalancedE2eShard(
  shard: string,
  env: NodeJS.ProcessEnv,
  webDir = path.resolve("apps/web"),
): Promise<string[] | null> {
  const parsed = parseShard(shard);
  if (!parsed) return null;

  let files: Set<string>;
  const prSmokeSpecs = env.E2E_SKIP_NIGHTLY ? readPrSmokeSpecs(webDir) : null;
  if (prSmokeSpecs) {
    files = new Set(prSmokeSpecs);
  } else {
    const raw = await capturePnpm(
      ["--filter", "@rakazo/web", "exec", "playwright", "test", "--list", "--reporter=json"],
      env,
    );
    const jsonStart = raw.indexOf("{");
    if (jsonStart < 0) return null;
    const report = JSON.parse(raw.slice(jsonStart)) as PlaywrightListSuite;
    files = new Set<string>();
    collectListedFiles(report, files);
  }
  // Fall back to Playwright's native test-level sharding when there are fewer spec files
  // than shards, so every shard runs and emits a blob report for CI merge.
  if (files.size < parsed.total) return null;

  const e2eDir = path.join(webDir, "e2e");
  const weighted: WeightedSpec[] = [...files].sort().map((file) => {
    const abs = path.isAbsolute(file) ? file : path.join(e2eDir, file);
    const source = readFileSync(abs, "utf8");
    return { file: file.replace(/\\/g, "/"), weight: estimateSpecWeight(source) };
  });

  return packShardSpecs(weighted, parsed.index, parsed.total).map(toPlaywrightSpecFilter);
}

/**
 * Estimates relative runtime of a Vitest integration suite from test count, subprocess usage,
 * harness tier, and file length so subprocess-heavy CLI suites and full-product testkit suites
 * are spread evenly across shards instead of piling onto shard 1.
 */
export function estimateIntegrationSuiteWeight(source: string, file = ""): number {
  const tests = Math.max(1, source.match(INTEGRATION_TEST_CASE)?.length ?? 0);
  const lines = source.split("\n").length;
  const normalized = file.replace(/\\/g, "/");

  let weight = 5;
  if (CHILD_PROCESS_IMPORT.test(source)) {
    // Subprocess-spawning suites (CLI / migration tests) pay Node/tsx startup per case.
    weight += 180 + tests * 45;
  } else if (normalized.startsWith("packages/testkit/")) {
    weight += 30 + tests * 10 + Math.ceil(lines / 60);
  } else if (normalized.startsWith("packages/db/")) {
    weight += tests * 2 + Math.ceil(lines / 120);
  } else {
    weight += tests * 3 + Math.ceil(lines / 80);
  }
  return Math.max(1, weight);
}

/**
 * Balances a list of integration suite paths across `shard` using LPT bin packing.
 * Returns null when `shard` is invalid or there are fewer suites than shards, so the
 * caller can fall back to Vitest's native sharding.
 */
export function selectBalancedIntegrationShard(
  suites: readonly string[],
  shard: string,
  rootDir = process.cwd(),
): string[] | null {
  const parsed = parseShard(shard);
  if (!parsed || suites.length < parsed.total) return null;

  const weighted: WeightedSpec[] = [...suites].sort().map((file) => {
    const abs = path.isAbsolute(file) ? file : path.join(rootDir, file);
    const source = readFileSync(abs, "utf8");
    return { file, weight: estimateIntegrationSuiteWeight(source, file) };
  });

  return packShardSpecs(weighted, parsed.index, parsed.total);
}
