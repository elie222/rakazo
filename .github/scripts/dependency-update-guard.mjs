/**
 * Refuses a dependency-update patch that changes what runs during `pnpm install`.
 *
 * Called by apply-dependency-update.sh with the package.json from HEAD and the one from the staged
 * patch. Comparing parsed JSON catches a key written with a JSON escape, which a diff-text check
 * would miss. `packageManager` picks the pnpm version the setup action runs.
 */
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const [basePath, nextPath, file] = process.argv.slice(2);

function read(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

const base = read(basePath) ?? {};
const next = read(nextPath);

if (next === null || typeof next !== "object" || Array.isArray(next)) {
  console.error(`::error::${file} is not a package manifest in the dependency patch.`);
  process.exit(1);
}
for (const field of ["scripts", "pnpm", "packageManager"]) {
  if (!isDeepStrictEqual(base[field], next[field])) {
    console.error(`::error::Dependency patch changes \`${field}\` in ${file}.`);
    process.exit(1);
  }
}
