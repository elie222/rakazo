export const message =
  'Do not compare an error\'s name to "AbortError" or "TimeoutError" inline. Use isAbortError(error) or isTimeoutError(error) from @rakazo/core.';

export const include = ["{packages,apps,infra}/**/*.{ts,tsx,mts,cts,js,mjs,cjs}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "**/e2e/**",
  "packages/core/src/**",
];

export const pattern = /\bname\s*[!=]==?\s*["'](?:AbortError|TimeoutError)["']/g;
