export const message =
  "Do not wrap fetch() by hand inside packages/adapters/src/providers/**. Use providerHttp or providerHttpJson from packages/adapters/src/network/provider-http.ts (or memoryHttpRequest for memory providers) for consistent deadlines, redirect rejection, bounded body reading, unread body cancellation, and Retry-After handling.";

export const include = ["packages/adapters/src/providers/**/*.{ts,tsx,mts,js,mjs}"];

export const exclude = ["**/*.{test,spec}.*", "**/*{.,-}test-support.*", "**/testing/**"];

// Direct fetch calls (not WebProvider's `async fetch(...)` method declarations).
export const pattern =
  /(?<!\basync\s)(?<![\w.$])(?:globalThis\.)?fetch\(|(?:\bthis\.(?:options\.|dependencies\.)?fetch(?:Impl)?|\bfetchImpl)\(/g;
