export const message =
  'Do not compare an error\'s name to "AbortError" or "TimeoutError" inline. Use isAbortError(error) or isTimeoutError(error) from @autobots/core.';

export const include = ["{packages,apps,infra}/**/*.{ts,tsx,mts,cts,js,mjs,cjs}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "**/e2e/**",
  "packages/core/src/**",
];

// `x.name === "AbortError"`, the literal first, or a literal list's `.includes(x.name)`.
export const pattern =
  /\bname\s*[!=]==?\s*["'](?:AbortError|TimeoutError)["']|["'](?:AbortError|TimeoutError)["']\s*[!=]==?\s*[\w$.?]*\bname\b|\[[^\]]*["'](?:AbortError|TimeoutError)["'][^\]]*\]\s*\.includes\([^)]*\bname\)/g;
