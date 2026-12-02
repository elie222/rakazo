/**
 * Refuses a dependency-update patch that changes what runs during `pnpm install`.
 *
 * Called by apply-dependency-update.sh with the package.json from HEAD and the one from the staged
 * patch, so the comparison is structural. A text check over the diff would miss a key written with
 * a JSON escape or at column zero, and would reject unrelated fields that merely look like one.
 */
import { readFileSync } from "node:fs";

const [basePath, nextPath, file] = process.argv.slice(2);

function read(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** JSON with object keys sorted, so a reordered file is not a change. */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const base = read(basePath) ?? {};
const next = read(nextPath);

if (next === null || typeof next !== "object" || Array.isArray(next)) {
  console.error(`::error::${file} is not a package manifest in the dependency patch.`);
  process.exit(1);
}
if (stable(base.scripts) !== stable(next.scripts)) {
  console.error(`::error::Dependency patch adds or changes install scripts in ${file}.`);
  process.exit(1);
}
if (stable(base.pnpm) !== stable(next.pnpm)) {
  console.error(`::error::Dependency patch changes pnpm settings in ${file}.`);
  process.exit(1);
}
// `packageManager` picks the pnpm version the setup action runs, so it is install-time too.
if (stable(base.packageManager) !== stable(next.packageManager)) {
  console.error(`::error::Dependency patch changes the package manager in ${file}.`);
  process.exit(1);
}
