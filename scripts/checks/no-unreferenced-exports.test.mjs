import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { findUnreferenced, readBaseline } from "./no-unreferenced-exports.mjs";

test("flags an export only its own file mentions", () => {
  const fixture = mkdtempSync(path.join(tmpdir(), "unreferenced-exports-"));
  after(() => rmSync(fixture, { recursive: true }));
  const sources = {
    "packages/core/src/a.ts": "export function used() {}\nexport const unused = 1;\n",
    "packages/core/src/b.ts": 'import { used } from "./a";\nused();\n',
    "packages/core/src/a.test.ts": "export const fromTest = 1;\n",
    "apps/mobile/app/_layout.tsx":
      'export const unstable_settings = { initialRouteName: "index" };\n',
  };
  for (const [file, text] of Object.entries(sources)) {
    mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
    writeFileSync(path.join(fixture, file), text);
  }
  assert.deepEqual(findUnreferenced(fixture, Object.keys(sources)), [
    "packages/core/src/a.ts:unused",
  ]);
});

test("the baseline matches today's unreferenced exports", () => {
  const baseline = readBaseline();
  const current = findUnreferenced();
  const allowed = new Set(baseline);
  assert.deepEqual(
    current.filter((entry) => !allowed.has(entry)),
    [],
    "No other file mentions these exports. Delete the code if nothing uses it, or drop `export` if only its own file does.",
  );
  const found = new Set(current);
  assert.deepEqual(
    baseline.filter((entry) => !found.has(entry)),
    [],
    "These baseline entries are fixed. Run `node scripts/checks/no-unreferenced-exports.mjs --tighten` so they cannot come back.",
  );
});
