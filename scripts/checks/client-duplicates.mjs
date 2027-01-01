import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { scanClients } from "./scan-clients.mjs";

const baseline = new URL("./client-duplicates.baseline.json", import.meta.url);
const { duplicates, statistics } = scanClients(
  ["apps/web/src", "apps/mobile/lib", "apps/mobile/components", "apps/mobile/app"],
  process.argv.includes("--compare-base") ? "HEAD^1" : undefined,
);

const pathOf = (file) => relative(process.cwd(), file.name).split(sep).join("/");
function fingerprint(mobile, web) {
  // Hash both fragments without line numbers so unrelated insertions do not invalidate a match.
  const hash = createHash("sha256");
  for (const file of [mobile, web]) {
    const lines = readFileSync(file.name, "utf8").split(/\r?\n/);
    hash.update(lines.slice(file.start - 1, file.end).join("\n")).update("\0");
  }
  return `${pathOf(mobile)} ↔ ${pathOf(web)} ${hash.digest("hex").slice(0, 16)}`;
}

const findings = [];
for (const match of duplicates) {
  const [mobile, web] = [match.firstFile, match.secondFile].sort((a, b) =>
    pathOf(a) < pathOf(b) ? -1 : 1,
  );
  if (!pathOf(mobile).startsWith("apps/mobile/") || !pathOf(web).startsWith("apps/web/")) continue;
  const kind = match.kind === "similar" ? `${match.method} ${match.similarity}` : match.kind;
  const detail = `${match.tokens} tokens (${kind}) ${pathOf(mobile)}:${mobile.start} ↔ ${pathOf(web)}:${web.start}`;
  const large = match.tokens >= 80 && (match.similarity ?? 1) >= 0.8;
  const key = large ? fingerprint(mobile, web) : null;
  findings.push({
    key,
    detail,
    large,
    tokens: match.tokens,
    isNew: match.isNew,
    pair: JSON.stringify([mobile.name, web.name]),
  });
}
const keys = findings
  .filter((f) => f.large)
  .map((f) => f.key)
  .sort();
const previous = JSON.parse(readFileSync(baseline, "utf8"));
const remaining = [...previous];
const added = [];
console.log(
  `Scanned ${statistics.total.sources} files. Found ${findings.length} cross-client matches, ${keys.length} above the CI threshold.`,
);
const notified = new Set();
for (const { key, detail, large, isNew, pair } of findings.sort((a, b) => b.tokens - a.tokens)) {
  const index = large ? remaining.indexOf(key) : -1;
  if (index >= 0) remaining.splice(index, 1);
  if (large && index < 0) added.push(detail);
  if (!large && isNew && !notified.has(pair)) {
    notified.add(pair);
    console.log(
      `::notice title=Review cross-client duplication::${detail.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`,
    );
  }
  if (process.argv.includes("--report")) console.log(large ? "large" : "review", detail);
}
if (process.argv.includes("--write-baseline")) {
  writeFileSync(baseline, `${JSON.stringify(keys, null, 2)}\n`);
} else if (!process.argv.includes("--report") && (added.length || remaining.length)) {
  for (const detail of added) console.error("New duplication:", detail);
  for (const key of remaining) console.error("Stale allowance:", key);
  console.error(
    "Share the logic in packages/core or packages/chat-ui. For removed or intentionally separate matches, run pnpm duplicates --write-baseline and review the diff.",
  );
  process.exitCode = 1;
}
