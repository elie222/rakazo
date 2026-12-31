export const message =
  "Do not redefine DAY_MS, HOUR_MS, or MINUTE_MS locally. Import them from @rakazo/core.";

export const include = ["{packages,apps}/**/*.{ts,tsx,mts,cts,js,mjs,cjs}"];

export const exclude = ["packages/core/src/primitives/time.ts"];

export const pattern = /\bconst\s+(?:DAY|HOUR|MINUTE)_MS\s*=/g;
