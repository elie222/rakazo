export const message =
  "Do not format Error messages inline with `e instanceof Error ? e.message : ...`. Use errorMessage(error, fallback?) from @rakazo/core, or pass `{ error }` directly to getLogger().";

export const include = ["{packages,apps}/**/*.{ts,tsx,mts,cts,js,mjs,cjs}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "**/e2e/**",
  "packages/core/src/primitives/user-error.ts",
  // Packages without a dependency on @rakazo/core, plus the standalone Chrome extension.
  "packages/adapter-kit/**",
  "packages/contracts/**",
  "packages/logging/**",
  "apps/chrome/**",
  // Loaded by apps/web/vite.config.ts under Node's native TS loader, which cannot resolve the @rakazo/core barrel.
  "apps/web/server/instance-theme.ts",
];

export const pattern = /([\w.$]+)\s+instanceof\s+Error\s*\?\s*\1\.message\s*:(?!\s*undefined\b)/g;
