// Nightly repo-wide cross-file duplicate check over server and shared packages (`apps/api/src`
// and `packages/*`, excluding testkit, generated files and vendored UI primitives). Keeps PR CI
// fast while catching copy-paste across server and package boundaries on main.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path, { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { scanClients } from "./scan-clients.mjs";

export const REPO_DUPLICATE_PATHS = ["apps/api/src", "packages"];
export const REPO_DUPLICATE_IGNORES = [
  "**/generated/**",
  "**/packages/testkit/**",
  "**/packages/ui-web/src/components/ui/**",
];
export const baselinePath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "repo-duplicates.baseline.json",
);

const MIN_TOKENS = 80;
const MIN_SIMILARITY = 0.8;

const isIgnoredPath = (rel) =>
  rel.includes("/generated/") ||
  rel.startsWith("packages/testkit/") ||
  rel.startsWith("packages/ui-web/src/components/ui/");

function fingerprint(first, second, pathOf) {
  // Hash both fragments without line numbers so unrelated insertions do not invalidate a match.
  const hash = createHash("sha256");
  for (const file of [first, second]) {
    const lines = readFileSync(file.name, "utf8").split(/\r?\n/);
    hash.update(lines.slice(file.start - 1, file.end).join("\n")).update("\0");
  }
  return `${pathOf(first)} ↔ ${pathOf(second)} ${hash.digest("hex").slice(0, 16)}`;
}

export function collectRepoDuplicates(paths = REPO_DUPLICATE_PATHS, root = process.cwd()) {
  const { duplicates, statistics } = scanClients(paths, undefined, REPO_DUPLICATE_IGNORES);
  const resolvedRoot = realpathSync(root);
  const pathOf = (file) => relative(resolvedRoot, realpathSync(file.name)).split(sep).join("/");
  const findings = [];
  for (const match of duplicates) {
    const [first, second] = [match.firstFile, match.secondFile].sort((a, b) =>
      pathOf(a) < pathOf(b) ? -1 : 1,
    );
    const firstPath = pathOf(first);
    const secondPath = pathOf(second);
    if (firstPath === secondPath || isIgnoredPath(firstPath) || isIgnoredPath(secondPath)) continue;
    const kind = match.kind === "similar" ? `${match.method} ${match.similarity}` : match.kind;
    const detail = `${match.tokens} tokens (${kind}) ${firstPath}:${first.start} ↔ ${secondPath}:${second.start}`;
    const large = match.tokens >= MIN_TOKENS && (match.similarity ?? 1) >= MIN_SIMILARITY;
    const key = large ? fingerprint(first, second, pathOf) : null;
    findings.push({ key, detail, large, tokens: match.tokens });
  }
  return { findings, sources: statistics.total.sources };
}

export function diffBaseline(findings, previous) {
  const remaining = [...previous];
  const added = [];
  const keys = [];
  for (const finding of findings) {
    if (!finding.large) continue;
    keys.push(finding.key);
    const index = remaining.indexOf(finding.key);
    if (index >= 0) remaining.splice(index, 1);
    else added.push(finding.detail);
  }
  keys.sort();
  return { keys, added, remaining };
}

/** Keeps only baseline entries that still match, so tightening never adds new allowances. */
export function tightenBaseline(findings, previous) {
  const { remaining } = diffBaseline(findings, previous);
  const stale = [...remaining];
  const kept = [];
  for (const key of previous) {
    const index = stale.indexOf(key);
    if (index >= 0) stale.splice(index, 1);
    else kept.push(key);
  }
  return kept.sort();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { findings, sources } = collectRepoDuplicates();
  const previous = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : [];
  const { keys, added, remaining } = diffBaseline(findings, previous);
  console.log(
    `Scanned ${sources} files. Found ${findings.length} cross-file matches, ${keys.length} above the nightly threshold.`,
  );
  if (process.argv.includes("--report")) {
    for (const { large, detail } of findings.sort((a, b) => b.tokens - a.tokens)) {
      console.log(large ? "large" : "review", detail);
    }
  } else if (process.argv.includes("--write-baseline")) {
    writeFileSync(baselinePath, `${JSON.stringify(keys, null, 2)}\n`);
  } else if (process.argv.includes("--tighten")) {
    writeFileSync(
      baselinePath,
      `${JSON.stringify(tightenBaseline(findings, previous), null, 2)}\n`,
    );
  } else {
    if (remaining.length > 0) {
      console.log(
        `${remaining.length} baseline allowance(s) are no longer matched. Run pnpm duplicates:repo --tighten to drop them.`,
      );
    }
    if (added.length > 0) {
      for (const detail of added) console.error("New duplication:", detail);
      console.error(
        "Share the logic in a common module. For intentionally separate matches, run pnpm duplicates:repo --write-baseline and review the diff.",
      );
      process.exitCode = 1;
    }
  }
}
