import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { count as countDeadlineJoins } from "./ratchets/async/no-inline-deadline-signal.mjs";
import { count as countClientlessQueries } from "./ratchets/ui/mobile-queries-name-the-client.mjs";
import {
  formatBaseline,
  loadRules,
  readBaseline,
  repoFiles,
  report,
  scan,
  slack,
  tighten,
  violations,
} from "./ratchets.mjs";

const rules = await loadRules();
const countFileLines = rules.find((rule) => rule.name === "max-file-lines").hits;
const files = repoFiles();
const found = scan(rules, files);

test("counts source files above 1,000 lines", () => {
  const text = "line\n".repeat(1000);
  for (const file of ["packages/core/src/task.ts", "packages/testkit/src/cli/flows.ts"]) {
    assert.deepEqual(countFileLines(text, file), []);
    assert.deepEqual(countFileLines(`${text}line`, file), [
      { line: 1001, text: "1001 lines, limit 1000" },
    ]);
  }
});

test("a grandfathered file can shrink but cannot grow back", () => {
  const file = "src/old.ts";
  const found = (lines) => new Map([[file, countFileLines("line\n".repeat(lines), file)]]);
  const baseline = tighten({ [file]: 500 }, found(1200));
  assert.deepEqual(baseline, { [file]: 200 });
  assert.deepEqual(violations(baseline, found(1200)), []);
  const offenders = violations(baseline, found(1201));
  assert.equal(offenders.length, 1);
  const rule = rules.find((rule) => rule.name === "max-file-lines");
  assert.equal(report(rule, offenders).split("\n").length, 3);
  assert.deepEqual(tighten(baseline, found(1000)), {});
});

test("flags a signal join that passes a timeout made earlier in the file", () => {
  const text = [
    "const timeout = AbortSignal.timeout(1000);",
    "const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;",
    "const other = AbortSignal.any([parent, controller.signal]);",
    "const property = AbortSignal.any([parent, options.timeout]);",
    "const maybe = ms ? AbortSignal.timeout(ms) : undefined;",
    "const joined = AbortSignal.any([parent, maybe]);",
    "const typed: AbortSignal = AbortSignal.timeout(1000);",
    "const withTyped = AbortSignal.any([parent, typed]);",
    "const run = async () => {",
    "  const inner = AbortSignal.timeout(1000);",
    "  return AbortSignal.any([parent, inner]);",
    "};",
  ].join("\n");
  assert.deepEqual(
    countDeadlineJoins(text).map((hit) => hit.line),
    [2, 6, 8, 11],
  );
});

test("flags a mobile query hook whose last argument is not the app's client", () => {
  const text = [
    'const me = useQuery(rpcQuery("me"));',
    "const pins = useQuery({ ...listRead, enabled });",
    "const notes = useQuery(read, queryClient);",
    "const sizes = useQuery(",
    "  { ...sizesRead, enabled: Boolean(spaceId) },",
    "  queryClient,",
    ");",
    "const runs = useInfiniteQuery({ queryKey, queryFn: () => read(queryClient) });",
    'const voice = useScreenQuery(rpcQuery("voice/status"));',
  ].join("\n");
  assert.deepEqual(
    countClientlessQueries(text).map((hit) => hit.line),
    [1, 2, 8],
  );
});

test("exempts tests and evals from the file line limit", () => {
  const text = "line\n".repeat(3000);
  for (const file of [
    "packages/core/src/task.test.ts",
    "apps/web/e2e/task.spec.ts",
    "infra/sandboxes/computer/test_task.py",
    "packages/testkit/src/cli/evals.ts",
    "packages/testkit/src/cli/approval-eval.ts",
    "packages/testkit/src/evals/suites/recall.ts",
  ]) {
    assert.deepEqual(countFileLines(text, file), [], file);
  }
});

for (const rule of rules) {
  test(`${rule.name}: no file is above its baseline`, () => {
    const offenders = violations(readBaseline(rule), found.get(rule.name));
    if (offenders.length === 0) return;
    const failure = new Error(report(rule, offenders));
    // The report is the whole story; a stack through the test runner only buries it.
    failure.stack = failure.message;
    throw failure;
  });

  // A fixed violation left in the baseline would let a new one back in unnoticed.
  test(`${rule.name}: baseline allows no more than the code has`, () => {
    const loose = slack(readBaseline(rule), found.get(rule.name));
    if (loose.length === 0) return;
    const failure = new Error(
      [
        `${rule.name}: these baseline entries allow more than the code has. Run node scripts/checks/ratchets.mjs --tighten ${rule.name}`,
        ...loose.map(
          ({ file, allowed, current }) => `  ${file}: ${current} found, ${allowed} allowed`,
        ),
      ].join("\n"),
    );
    failure.stack = failure.message;
    throw failure;
  });

  test(`${rule.name}: baseline is sorted with one entry per line`, () => {
    const baseline = readBaseline(rule);
    for (const [file, allowed] of Object.entries(baseline)) {
      assert.ok(
        Number.isInteger(allowed) && allowed > 0,
        `${file}: allowed count must be 1 or more`,
      );
    }
    if (Object.keys(baseline).length === 0) return;
    assert.equal(
      readFileSync(rule.baselinePath, "utf8"),
      formatBaseline(baseline),
      "Run node scripts/checks/ratchets.mjs --tighten to rewrite it",
    );
  });

  // A glob that matches nothing turns the rule off and reads as a clean run, so a typo in
  // `include` has to fail here rather than pass for years.
  test(`${rule.name}: include still matches a tracked file`, () => {
    assert.ok(
      files.some((file) => rule.matches(file)),
      "no tracked file matches this rule's include globs any more",
    );
  });
}

const fixture = mkdtempSync(path.join(tmpdir(), "ratchets-"));
after(() => rmSync(fixture, { recursive: true }));
mkdirSync(path.join(fixture, "rules"));
mkdirSync(path.join(fixture, "src"));
writeFileSync(
  path.join(fixture, "rules/no-sleep.mjs"),
  `export const message = "Wait on the condition.";
export const include = ["src/**/*.ts"];
export const exclude = ["**/*.test.ts"];
export const pattern = /sleep\\(/;
`,
);
writeFileSync(
  path.join(fixture, "rules/short-files.mjs"),
  `export const message = "Split the file.";
export const include = ["src/**"];
export const count = (text, file) =>
  text.split("\\n").length > 4 ? [{ line: 4, text: \`\${file} is too long\` }] : [];
`,
);
const sources = {
  "src/old.ts": "sleep(1);\nrun();\nsleep(2);\n",
  "src/new.ts": "run();\n  sleep(3); // settle\n",
  "src/clean.ts": "run();\n",
  "src/old.test.ts": "sleep(1);\n",
  "src/long.md": "1\n2\n3\n4\n",
};
for (const [file, text] of Object.entries(sources)) writeFileSync(path.join(fixture, file), text);

test("a single rule can run when an unrelated module cannot load", async () => {
  const dir = path.join(fixture, "single");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "broken.mjs"), 'throw new Error("unexpected import");');
  writeFileSync(
    path.join(dir, "no-sleep.mjs"),
    readFileSync(path.join(fixture, "rules/no-sleep.mjs")),
  );
  const rules = await loadRules(dir, "no-sleep");
  assert.deepEqual(
    rules.map((rule) => rule.name),
    ["no-sleep"],
  );
});

async function scanFixture() {
  const fixtureRules = await loadRules(path.join(fixture, "rules"));
  const hits = scan(fixtureRules, [...Object.keys(sources), "src/deleted.ts"], fixture);
  return { noSleep: fixtureRules[0], shortFiles: fixtureRules[1], hits };
}

test("a file above its baseline fails and one at or below it passes", async () => {
  const { noSleep, hits } = await scanFixture();
  const sleeps = hits.get("no-sleep");
  assert.deepEqual(
    violations({ "src/old.ts": 1, "src/new.ts": 1 }, sleeps).map(({ file }) => file),
    ["src/old.ts"],
  );
  assert.deepEqual(violations({ "src/old.ts": 2, "src/new.ts": 5, "src/gone.ts": 3 }, sleeps), []);
  assert.equal(
    report(noSleep, violations({ "src/old.ts": 1, "src/new.ts": 1 }, sleeps)),
    [
      "no-sleep: Wait on the condition.",
      "  src/old.ts: 2 found, 1 allowed",
      "  src/old.ts:1  sleep(1);",
      "  src/old.ts:3  sleep(2);",
    ].join("\n"),
  );
});

test("a hit in a file absent from the baseline fails", async () => {
  const { noSleep, shortFiles, hits } = await scanFixture();
  assert.equal(
    report(noSleep, violations({ "src/old.ts": 2 }, hits.get("no-sleep"))),
    "no-sleep: Wait on the condition.\n  src/new.ts:2  sleep(3); // settle",
  );
  assert.equal(
    report(shortFiles, violations({}, hits.get("short-files"))),
    "short-files: Split the file.\n  src/long.md:4  src/long.md is too long",
  );
});

test("tighten lowers counts and drops clean or missing files, and never raises or adds", async () => {
  const { hits } = await scanFixture();
  assert.deepEqual(
    tighten(
      { "src/old.ts": 5, "src/new.ts": 1, "src/clean.ts": 2, "src/gone.ts": 1 },
      hits.get("no-sleep"),
    ),
    { "src/old.ts": 2, "src/new.ts": 1 },
  );
  assert.deepEqual(tighten({ "src/old.ts": 1 }, hits.get("no-sleep")), { "src/old.ts": 1 });
});

test("slack lists entries above the current count, including gone and clean files", async () => {
  const { hits } = await scanFixture();
  assert.deepEqual(
    slack(
      { "src/old.ts": 3, "src/new.ts": 1, "src/clean.ts": 2, "src/gone.ts": 1 },
      hits.get("no-sleep"),
    ),
    [
      { file: "src/old.ts", allowed: 3, current: 2 },
      { file: "src/clean.ts", allowed: 2, current: 0 },
      { file: "src/gone.ts", allowed: 1, current: 0 },
    ],
  );
});

test("baselines are written with sorted keys, one entry per line", () => {
  assert.equal(formatBaseline({ "b.ts": 1, "a/c.ts": 2 }), '{\n  "a/c.ts": 2,\n  "b.ts": 1\n}\n');
});
