export const message =
  "Do not throw new ORPCError(...) directly outside apps/api/src/rpc-errors.ts. Throw a domain error extending ClientError from @rakazo/core and let handleRpcError translate it.";

export const include = ["{apps,packages}/**/*.{ts,tsx,mts}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "apps/api/src/rpc-errors.ts",
];

export const pattern = /\bnew\s+ORPCError\(/g;
