export const message =
  "Do not call response.body?.cancel() directly. Use cancelResponseBody(response) from @rakazo/core: it cancels best-effort without awaiting a stalled stream or leaking rejections.";

export const include = ["{apps,packages,infra}/**/*.{ts,tsx,mts,cts,js,mjs,cjs}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "**/*{.,-}test-support.*",
  "**/testing/**",
  "**/e2e/**",
  "packages/core/src/primitives/http-response.ts",
];

export const pattern = /\.body\??\.cancel\(/g;
