export const message =
  "Do not hand-roll a listener Set (`new Set<(...) => void>()`). Use createListeners() from @rakazo/core (or @rakazo/core/listeners in startup-budgeted bundles).";

export const include = ["{packages,apps}/**/*.{ts,tsx}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "**/e2e/**",
  "packages/testkit/**",
  "packages/core/src/primitives/{listeners,keyed-listeners}.ts",
];

export const pattern = /\bnew\s+Set<\s*\([^)]*\)\s*=>\s*void\s*>\(\)/g;
