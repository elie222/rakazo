// Code kept only so the previous release keeps working during a deploy carries
// `compat-shim(after vX.Y.Z)`, naming the latest release when it was added. It ships in the next
// release, so once a second release follows that one nothing running still needs it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { count as countUnmarkedCompatShims } from "./ratchets/no-unmarked-compat-shims.mjs";
import { violations } from "./ratchets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SELF = "scripts/checks/compat-shims.test.mjs";
const SCANNED = /\.(?:[cm]?[jt]sx?|sql|prisma|sh|ya?ml|py|kt|swift)$/;
// An applied migration never changes (its checksum is part of the schema); a later one undoes its shim.
const APPLIED_MIGRATIONS = "packages/db/prisma/migrations/";
const MARKER = /compat-shim\(after v(\d+\.\d+\.\d+)\)/g;
const RELEASE_HEADING = /^## \[(\d+\.\d+\.\d+)\]/gm;
const RELEASES_UNTIL_DUE = 2;

const compareVersions = (a, b) => {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

/** Tracked files containing `text`; `git grep` exits 1 when there are none. */
function gitGrep(text) {
  try {
    return execFileSync("git", ["grep", "-lzF", text], { cwd: root, encoding: "utf8" });
  } catch (error) {
    if (error.status === 1) return "";
    throw error;
  }
}

function releasedVersions(changelog) {
  return [...changelog.matchAll(RELEASE_HEADING)].map((match) => match[1]);
}

function shimProblems(file, text, released) {
  return text.split("\n").flatMap((line, index) =>
    [...line.matchAll(MARKER)].flatMap(([, version]) => {
      const where = `${file}:${index + 1}`;
      if (!released.includes(version))
        return [`${where} names v${version}, which is not a release in CHANGELOG.md`];
      const newer = released.filter((other) => compareVersions(other, version) > 0);
      if (newer.length < RELEASES_UNTIL_DUE) return [];
      return [
        `${where} keeps upgrades from v${version} working, but v${newer[0]} has shipped since: remove the shim`,
      ];
    }),
  );
}

test("compatibility shims are removed once nothing running needs them", () => {
  const released = releasedVersions(readFileSync(path.join(root, "CHANGELOG.md"), "utf8"));
  assert.ok(released.length > 0, "CHANGELOG.md lists no releases");
  const files = gitGrep("compat-shim(after")
    .split("\0")
    .filter((file) => SCANNED.test(file) && file !== SELF && !file.startsWith(APPLIED_MIGRATIONS));
  const problems = files.flatMap((file) =>
    shimProblems(file, readFileSync(path.join(root, file), "utf8"), released),
  );
  assert.deepEqual(problems, []);
});

test("a shim is due once two releases follow the one it names", () => {
  const released = releasedVersions(
    "## [Unreleased]\n## [0.12.0] - x\n## [0.11.1] - x\n## [0.11.0] - x\n",
  );
  assert.deepEqual(released, ["0.12.0", "0.11.1", "0.11.0"]);
  const text = [
    "// compat-shim(after v0.12.0): fine",
    "// compat-shim(after v0.11.1): fine",
    "// compat-shim(after v0.11.0): due",
    "// compat-shim(after v0.9.9): unknown",
  ].join("\n");
  assert.deepEqual(shimProblems("a.ts", text, released), [
    "a.ts:3 keeps upgrades from v0.11.0 working, but v0.12.0 has shipped since: remove the shim",
    "a.ts:4 names v0.9.9, which is not a release in CHANGELOG.md",
  ]);
});

test("flags unmarked server comments about previous-release or rolling-deploy compatibility", () => {
  const text = [
    "// The previous release wrote rows without this column.",
    "const legacy = true;",
    "// compat-shim(after v0.49.0): keeps older workers from dropping the field",
    "// during a rolling deploy.",
    "/**",
    " * Pre-v2 rows have no digest yet.",
    " */",
    "/**",
    " * compat-shim(after v0.49.0)",
    " * Keeps older releases working during a deploy.",
    " */",
    'const ignored = "previous release during a rolling deploy";',
    "// Older servers omit this optional field.",
    "const next = 1; // older workers ignore this flag",
  ].join("\n");
  const hits = countUnmarkedCompatShims(text, "apps/api/src/example.ts");
  assert.deepEqual(
    hits.map((hit) => hit.line),
    [1, 6, 14],
  );
  // Proves a newly added unmarked shim in a previously clean file fails the ratchet.
  assert.equal(violations({}, new Map([["apps/api/src/example.ts", hits]])).length, 1);

  const python = [
    "# Keep supporting the previous release here.",
    "legacy = True",
    "# compat-shim(after v0.49.0): drain older workers",
    "# during a deploy.",
    'label = "rolling deploy"',
  ].join("\n");
  assert.deepEqual(
    countUnmarkedCompatShims(python, "infra/sandboxes/computer/helper.py").map((hit) => hit.line),
    [1],
  );
});
