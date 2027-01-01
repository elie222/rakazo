export const message =
  "Do not call .getReader() directly to read a bounded HTTP body. Use readResponseWithin, readResponseTextWithin, readResponsePrefix, readResponseTextPrefix, readBoundedJsonResponse, readRequestBodyBytes or readRequestBodyText from @rakazo/core. Only streaming parsers or pass-through stream wrappers belong in the baseline.";

export const include = ["{apps,packages,infra}/**/*.{ts,tsx,mts,cts,js,mjs,cjs}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "**/e2e/**",
  "packages/core/src/primitives/http-response.ts",
];

export const pattern = /\.getReader\(/g;
