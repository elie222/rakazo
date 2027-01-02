export const message =
  "Take transaction-scoped advisory locks through `advisoryLock` or `tryAdvisoryLock` from @rakazo/db (packages/db/src/database/advisory-locks.ts), with a named key constructor that preserves its namespace and seed.";

export const include = ["{apps,packages}/*/src/**/*.{ts,tsx,mts,cts}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "packages/db/src/database/advisory-locks.ts",
];

const ADVISORY_XACT_LOCK = /\bpg_(?:try_)?advisory_xact_lock(?:_shared)?\b/;
const COMMENT = /^\s*(?:\/\/|\/?\*)/;

export function count(text) {
  if (!ADVISORY_XACT_LOCK.test(text)) return [];
  return text
    .split("\n")
    .flatMap((line, index) =>
      ADVISORY_XACT_LOCK.test(line) && !COMMENT.test(line)
        ? [{ line: index + 1, text: line.trim() }]
        : [],
    );
}
