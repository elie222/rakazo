import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  baselinePath,
  collectRepoDuplicates,
  diffBaseline,
  tightenBaseline,
} from "./repo-duplicates.mjs";

const SHARED_BODY = (
  name,
) => `export function ${name}(items: Array<{ id: string; status: string; weight: number }>) {
  const active = items.filter((item) => item.status === "active" && item.weight > 0);
  const grouped = new Map<string, number>();
  for (const item of active) {
    grouped.set(item.id, (grouped.get(item.id) ?? 0) + item.weight);
  }
  const ranked = [...grouped.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return ranked.map(([id, total]) => ({ id, total, ratio: total / Math.max(1, active.length) }));
}
`;

test("flags new cross-file duplication, respects baseline and skips generated/testkit files", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "repo-duplicates-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    "apps/api/src/a.ts": SHARED_BODY("rankAlpha"),
    "packages/core/src/b.ts": SHARED_BODY("rankBeta"),
    "packages/db/src/generated/c.ts": SHARED_BODY("rankGenerated"),
    "packages/testkit/src/d.ts": SHARED_BODY("rankTestkit"),
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }

  const { findings } = collectRepoDuplicates(
    [path.join(root, "apps/api/src"), path.join(root, "packages")],
    root,
  );
  const large = findings.filter((finding) => finding.large);
  assert.equal(large.length, 1);
  assert.match(large[0].key, /^apps\/api\/src\/a\.ts ↔ packages\/core\/src\/b\.ts [0-9a-f]{16}$/);

  // A new duplicate not in the baseline fails.
  const fresh = diffBaseline(findings, []);
  assert.equal(fresh.added.length, 1);

  // Baselining it passes; tightening keeps it and drops stale allowances without adding new ones.
  const baselined = diffBaseline(findings, fresh.keys);
  assert.deepEqual(baselined.added, []);
  assert.deepEqual(baselined.remaining, []);
  assert.deepEqual(
    tightenBaseline(findings, [
      ...fresh.keys,
      "apps/api/src/old.ts ↔ packages/core/src/old.ts 0000000000000000",
    ]),
    fresh.keys,
  );
});

test("repo-duplicates baseline is a sorted list of valid digests", () => {
  const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  assert.ok(Array.isArray(baseline));
  assert.deepEqual(baseline, [...baseline].sort(), "Keep repo-duplicates.baseline.json sorted");
  for (const entry of baseline) {
    assert.match(entry, /^.+ ↔ .+ [0-9a-f]{16}$/);
  }
});
