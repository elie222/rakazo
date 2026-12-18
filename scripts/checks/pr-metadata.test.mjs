import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bodyProblems,
  fileSizeBaselinePath,
  fileSizeProblems,
  parseChanges,
  privacyProblems,
  pullRequestProblems,
  scopeProblems,
  sourceSizeProblems,
  titleProblems,
} from "./pr-metadata.mjs";
import { loadRules } from "./ratchets.mjs";

const body =
  "## What\n\nDoes a thing.\n\n## Why\n\nIt was missing.\n\n## Changes\n\n- One.\n\n## Risk\n\nNone.\n\n## Tested\n\nUnit tests.\n";

test("accepts a plain title and the standard sections", () => {
  assert.deepEqual(titleProblems("Let a bot archive itself"), []);
  assert.deepEqual(bodyProblems(body), []);
});

test("rejects a type prefix in the title", () => {
  assert.equal(titleProblems("feat(web): add pins").length, 1);
  assert.equal(titleProblems("[Bug] Pins vanish").length, 1);
});

test("rejects a description without the sections, out of order or left empty", () => {
  assert.match(bodyProblems("Fixes the thing.").join(), /add the ## What, ## Why/);
  assert.match(
    bodyProblems(
      body
        .replace("## Why", "## Tmp")
        .replace("## Tested", "## Why")
        .replace("## Tmp", "## Tested"),
    ).join(),
    /order/,
  );
  assert.match(bodyProblems(body.replace("Unit tests.", "")).join(), /fill in the ## Tested/);
});

test("rejects local paths and real email addresses but not placeholders", () => {
  assert.equal(privacyProblems("see /Users/someone/project/file.ts").length, 1);
  assert.equal(privacyProblems("mail someone@company.io").length, 1);
  assert.equal(privacyProblems("path=/Users/someone/project").length, 1);
  assert.equal(privacyProblems("ask someone@anthropic.com").length, 1);
  assert.deepEqual(privacyProblems("the computer's /home/rakazo, user@example.com"), []);
  assert.deepEqual(privacyProblems("Co-Authored-By: Claude <noreply@anthropic.com>"), []);
});

test("keeps CHANGELOG.md to release pull requests", () => {
  const files = [{ status: "M", path: "CHANGELOG.md" }];
  assert.equal(scopeProblems("Let a bot archive itself", files).length, 1);
  assert.deepEqual(scopeProblems("Release v1.2.3", files), []);
});

test("keeps catalog edits out of feature pull requests unless a language is added", () => {
  const catalog = { status: "M", path: "packages/i18n/locales/de/messages.po" };
  const code = { status: "M", path: "apps/web/src/App.tsx" };
  assert.equal(scopeProblems("Show pins", [catalog, code]).length, 1);
  assert.deepEqual(scopeProblems("Translate new strings", [catalog]), []);
  assert.deepEqual(
    scopeProblems("Add Polish", [
      code,
      catalog,
      { status: "A", path: "packages/i18n/locales/pl/messages.po" },
    ]),
    [],
  );
});

test("skips the description sections only when every file is a catalog", () => {
  const catalog = { status: "M", path: "packages/i18n/locales/de/messages.po" };
  const readme = { status: "M", path: "packages/i18n/locales/de/README.md" };
  const pr = { title: "Translate new strings", body: "Fills the German gaps." };
  assert.deepEqual(pullRequestProblems({ ...pr, files: [catalog] }), []);
  assert.equal(pullRequestProblems({ ...pr, files: [readme] }).length, 1);
});

test("file size exceptions may shrink or disappear but cannot be added or raised", () => {
  const before = { "large.ts": 12, "split.ts": 8 };
  assert.deepEqual(fileSizeProblems(before, { "large.ts": 11 }), []);
  const problems = fileSizeProblems(before, { "large.ts": 13, "new.ts": 1 });
  assert.equal(problems.length, 2);
  assert.match(problems[0], /large.ts/);
  assert.match(problems[1], /new.ts/);
});

test("a renamed file keeps only its own allowance", () => {
  const before = { "large.ts": 12 };
  const files = [{ status: "A", path: "moved.ts", previousPath: "large.ts" }];
  assert.deepEqual(fileSizeProblems(before, { "moved.ts": 12 }, files), []);
  assert.equal(fileSizeProblems(before, { "moved.ts": 13 }, files).length, 1);
  const duplicate = fileSizeProblems(before, { ...before, "moved.ts": 12 }, files);
  assert.equal(duplicate.length, 1);
  assert.match(duplicate[0], /large.ts/);
});

test("a split cannot spread excess lines to new files", () => {
  const before = { "large.ts": 12 };
  const problems = fileSizeProblems(before, { "large.ts": 4, "extra.ts": 3 });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /extra.ts/);
});

test("invalid baselines cannot hide raised allowances", () => {
  for (const invalid of [
    null,
    [],
    "text",
    ...["x", 0, -1, 0.5, null].map((value) => ({ a: value })),
  ]) {
    assert.equal(fileSizeProblems({}, invalid).length, 1);
    assert.equal(fileSizeProblems(invalid, {}).length, 1);
  }
  assert.equal(fileSizeProblems({}, { constructor: 1 }).length, 1);
});

test("the file size rule and its regular baseline can move together but cannot change names", () => {
  const rule = "100644 scripts/checks/ratchets/topic folder/max-file-lines.mjs";
  const path = "scripts/checks/ratchets/topic folder/max-file-lines.baseline.json";
  assert.equal(fileSizeBaselinePath([rule, `100644 ${path}`]), path);
  assert.equal(fileSizeBaselinePath([rule]), undefined);
  assert.throws(() => fileSizeBaselinePath([rule.replace("topic folder", "too/deep")]));
  assert.throws(() => fileSizeBaselinePath(["100644 other.mjs", "100644 other.baseline.json"]));
  assert.throws(() => fileSizeBaselinePath([rule, `120000 ${path}`]));
  assert.throws(() => fileSizeBaselinePath([rule, `100644 elsewhere/${path}`]));
});

test("trusted size checks measure changed blobs even when allowances are unchanged", async () => {
  const [rule] = await loadRules(undefined, "max-file-lines");
  const files = parseChanges(
    Buffer.from(
      ":100644 100644 abc def R100\0old.ts\0new.ts\0:000000 100644 000 aaa A\0new.test.ts\0",
    ),
  );
  const read = () => "line\n".repeat(1001);
  assert.equal(sourceSizeProblems(rule, {}, files, read).length, 1);
  assert.deepEqual(sourceSizeProblems(rule, { "new.ts": 1 }, files, read), []);
});

test("shrinking or deleting an oversized file must retire unused lines", async () => {
  const [rule] = await loadRules(undefined, "max-file-lines");
  const files = parseChanges(
    Buffer.from(":100644 100644 abc def M\0smaller.ts\0:100644 000000 abc 000 D\0gone.ts\0"),
  );
  const read = () => "line\n".repeat(1001);
  const stale = { "smaller.ts": 2, "gone.ts": 1 };
  assert.equal(sourceSizeProblems(rule, stale, files, read).length, 2);
  assert.deepEqual(sourceSizeProblems(rule, { "smaller.ts": 1 }, files, read), []);
});

test("source links cannot pass by measuring the length of the target path", async () => {
  const [rule] = await loadRules(undefined, "max-file-lines");
  const files = parseChanges(Buffer.from(":000000 120000 000 abc A\0linked.ts\0"));
  assert.match(sourceSizeProblems(rule, {}, files, () => "target.txt")[0], /symbolic link/);
});

test("Git paths with line breaks count, but submodules and exempt links need no blob", async () => {
  const [rule] = await loadRules(undefined, "max-file-lines");
  const files = parseChanges(
    Buffer.from(
      ":000000 100644 000 abc A\0odd\nfolder/new.ts\0:000000 160000 000 def A\0module.ts\0" +
        ":000000 120000 000 aaa A\0linked.test.ts\0:000000 120000 000 bbb A\0packages/testkit/src/evals/linked.ts\0",
    ),
  );
  const problems = sourceSizeProblems(rule, {}, files, (blob) => {
    assert.equal(blob, "abc");
    return "line\n".repeat(1001);
  });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /1001 lines/);
});

test("distinct invalid UTF-8 names cannot transfer a real path's allowance", () => {
  const files = parseChanges(
    Buffer.from(":100644 100644 abc def R100\0\xff.ts\0\xfe.ts\0", "latin1"),
  );
  const baseline = { "�.ts": 1 };
  assert.deepEqual(fileSizeProblems(baseline, baseline, files), []);
});
