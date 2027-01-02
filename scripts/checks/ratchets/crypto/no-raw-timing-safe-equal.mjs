export const message =
  "Do not call timingSafeEqual directly or compare a bearer token with ===. Use secretEquals, or verifyHexHmac for a hex HMAC signature, from @rakazo/core/node/secret-equals: it checks length first, so a wrong-length credential is rejected instead of throwing.";

export const include = ["{apps,packages,infra}/**/*.{ts,tsx,mts}"];

export const exclude = [
  "packages/core/src/node/secret-equals.ts",
  "**/*.{test,spec}.*",
  "**/*.test-support.ts",
  "**/*-emulator.ts",
  "packages/testkit/**",
];

export const pattern = /\btimingSafeEqual\(|[!=]==\s*`Bearer |`Bearer [^`]*`\s*[!=]==/g;
