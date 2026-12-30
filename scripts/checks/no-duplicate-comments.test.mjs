import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  baselinePath,
  duplicateSlack,
  duplicateViolations,
  findDuplicateComments,
  MIN_FILES,
  readBaseline,
  tightenBaseline,
} from "./no-duplicate-comments.mjs";
import { formatBaseline } from "./ratchets.mjs";

test("flags a 5+-word comment sentence repeated across 3+ production files and skips directives/tests", () => {
  const fixture = mkdtempSync(path.join(tmpdir(), "duplicate-comments-"));
  after(() => rmSync(fixture, { recursive: true }));
  const repeated = "// Keep the normalized value in sync before writing the record.\n";
  const license = "// Licensed under the Apache License Version 2.0 for all users.\n";
  const directive =
    "// biome-ignore lint/suspicious/noExplicitAny: third-party SDK types are untyped.\n";
  const short = "// Short four word note.\n";
  const sources = {
    "packages/core/src/a.ts": `${repeated}${license}${directive}${short}export const a = 1;\n`,
    "packages/core/src/b.ts": `${repeated}${license}${directive}${short}export const b = 2;\n`,
    "packages/core/src/c.ts": `${repeated}${license}${directive}${short}export const c = 3;\n`,
    "packages/core/src/d.test.ts": `${repeated}export const d = 4;\n`,
    "packages/core/src/generated/e.ts": `${repeated}export const e = 5;\n`,
    "packages/core/src/f.ts":
      'const notAComment = "Keep the normalized value in sync before writing the record.";\n',
  };
  for (const [file, text] of Object.entries(sources)) {
    mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
    writeFileSync(path.join(fixture, file), text);
  }

  const found = findDuplicateComments(fixture, Object.keys(sources));
  assert.deepEqual(
    [...found.keys()],
    ["keep the normalized value in sync before writing the record"],
  );
  assert.deepEqual(found.get("keep the normalized value in sync before writing the record"), [
    { file: "packages/core/src/a.ts", line: 1 },
    { file: "packages/core/src/b.ts", line: 1 },
    { file: "packages/core/src/c.ts", line: 1 },
  ]);
  // A new duplicate sentence not in the baseline fails immediately.
  assert.equal(duplicateViolations({}, found).length, 1);
  // Adding a 4th copy of a sentence baselined at 3 also fails.
  assert.equal(
    duplicateViolations({ "keep the normalized value in sync before writing the record": 2 }, found)
      .length,
    1,
  );
  assert.deepEqual(
    tightenBaseline(
      {
        "keep the normalized value in sync before writing the record": 5,
        "cleaned up comment sentence no longer repeated anywhere": 3,
      },
      found,
    ),
    { "keep the normalized value in sync before writing the record": 3 },
  );
});

const found = findDuplicateComments();
const baseline = readBaseline();

test("no new or expanded cross-file duplicate comment sentences", () => {
  const offenders = duplicateViolations(baseline, found);
  if (offenders.length === 0) return;
  const lines = [
    "These comment sentences appear in 3 or more production files. Extract the shared primitive or check instead of repeating the note across files:",
    ...offenders.flatMap(({ sentence, sites, allowed }) => [
      `  "${sentence}" (${sites.length} files${allowed > 0 ? `, ${allowed} allowed` : ""})`,
      ...sites.slice(0, 6).map(({ file, line }) => `    ${file}:${line}`),
    ]),
  ];
  const failure = new Error(lines.join("\n"));
  failure.stack = failure.message;
  throw failure;
});

test("duplicate-comment baseline allows no more than the code has", () => {
  const loose = duplicateSlack(baseline, found);
  if (loose.length === 0) return;
  const failure = new Error(
    [
      "These duplicate-comment baseline entries can be tightened. Run node scripts/checks/no-duplicate-comments.mjs --tighten",
      ...loose.map(
        ({ sentence, allowed, current }) => `  "${sentence}": ${current} found, ${allowed} allowed`,
      ),
    ].join("\n"),
  );
  failure.stack = failure.message;
  throw failure;
});

test("duplicate-comment baseline is sorted and valid", () => {
  for (const [sentence, allowed] of Object.entries(baseline)) {
    assert.ok(
      Number.isInteger(allowed) && allowed >= MIN_FILES,
      `"${sentence}": allowed file count must be ${MIN_FILES} or more`,
    );
  }
  if (Object.keys(baseline).length === 0) return;
  assert.equal(
    readFileSync(baselinePath, "utf8"),
    formatBaseline(baseline),
    "Run node scripts/checks/no-duplicate-comments.mjs --tighten to rewrite it",
  );
});
