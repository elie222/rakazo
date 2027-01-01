export const message =
  "Use `keysetTake(limit)` and `keysetPage(rows, limit, toCursor)` from @rakazo/core (packages/core/src/primitives/pagination.ts) instead of hand-rolling `take: limit + 1` and slicing.";

export const include = ["{apps,packages}/*/src/**/*.{ts,tsx,mts,cts}"];

export const exclude = ["**/*.{test,spec}.*"];

export const pattern = /\btake:\s*\w+\s*\+\s*1\b/g;
