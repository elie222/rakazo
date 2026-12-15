export const message =
  "Avoid `as unknown as` in production code: it bypasses Biome's noExplicitAny ban. Narrow with a type guard, refine the callee's parameter type, or isolate an unavoidable third-party boundary cast in one typed helper.";

export const include = ["{apps,packages}/**/*.{ts,tsx,mts,cts}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "packages/testkit/**",
  "apps/exact/**",
  "apps/web/e2e/**",
];

export const pattern = /\bas\s+unknown\s+as\b/g;
