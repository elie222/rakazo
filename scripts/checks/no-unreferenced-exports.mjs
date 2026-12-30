// Finds exports in apps/* and packages/* whose name no other tracked file mentions: dead code, or
// an `export` the file does not need. Run with --tighten to drop fixed entries from the baseline.
// See README.md.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
export const baselinePath = path.join(here, "no-unreferenced-exports.baseline.json");

const SOURCE = /^(?:apps|packages)\/[^/]+\/.+\.(?:ts|tsx|mts|mjs|js)$/;
// Tests, declarations and config files; Expo Router screens, whose exports the router reads; and
// the marketing site, whose modules also serve pages cloned in from a private repository at build.
const SKIP =
  /\.(?:test|spec)\.|\.d\.ts$|(?:^|\/)[^/]+\.config\.[a-z]+$|^apps\/mobile\/app\/|^apps\/www\//;
const EXPORT =
  /^export\s+(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|const|let|var|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/gm;
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
const TEXT =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|astro|md|mdx|json|jsonc|yml|yaml|html|css|sh|rs|py|toml)$/;

// A local run also reads files not yet staged, as ratchets.mjs does; CI has none.
const UNTRACKED = process.env.CI ? [] : ["--others", "--exclude-standard"];

function trackedFiles(root) {
  return execFileSync("git", ["ls-files", "-z", "--cached", ...UNTRACKED], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
    .split("\0")
    .filter((file) => TEXT.test(file) && path.join(root, file) !== baselinePath);
}

function read(root, file) {
  try {
    return readFileSync(path.join(root, file), "utf8");
  } catch (error) {
    // Deleted in the working tree but still in the index, or a submodule directory.
    if (error.code === "ENOENT" || error.code === "EISDIR") return undefined;
    throw error;
  }
}

/** Sorted `path:name` entries for exports no other tracked file mentions. */
export function findUnreferenced(root = repoRoot, files = trackedFiles(root)) {
  const texts = new Map();
  const exports = new Map();
  for (const file of files) {
    // A locally mounted Exact checkout must not change the baseline for the core repository.
    if (file.startsWith("apps/exact/")) continue;
    const text = read(root, file);
    if (text === undefined) continue;
    texts.set(file, text);
    if (!SOURCE.test(file) || SKIP.test(file)) continue;
    for (const match of text.matchAll(EXPORT)) {
      const owners = exports.get(match[1]) ?? new Set();
      owners.add(file);
      exports.set(match[1], owners);
    }
  }
  const referencedFrom = new Map([...exports.keys()].map((name) => [name, new Set()]));
  for (const [file, text] of texts) {
    for (const [name] of text.matchAll(IDENTIFIER)) referencedFrom.get(name)?.add(file);
  }
  const found = [];
  for (const [name, owners] of exports) {
    const users = referencedFrom.get(name);
    for (const owner of owners) {
      if ([...users].every((file) => file === owner)) found.push(`${owner}:${name}`);
    }
  }
  return found.sort();
}

export function readBaseline() {
  return JSON.parse(readFileSync(baselinePath, "utf8"));
}

// Keeps only entries that are still unreferenced, so a cleanup never adds new ones to the baseline.
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--tighten")) {
  const current = new Set(findUnreferenced());
  const kept = readBaseline().filter((entry) => current.has(entry));
  writeFileSync(baselinePath, `${JSON.stringify(kept, null, 2)}\n`);
}
