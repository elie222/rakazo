export const message =
  "Do not mint or hash a bearer token by hand. Use mintToken(prefix?), hashToken and tokenMatches from @rakazo/core/node/opaque-token, and sha256Hex for any other hex digest.";

export const include = ["{apps,packages,infra}/**/*.{ts,tsx,mts}"];

export const exclude = ["packages/core/src/node/opaque-token.ts", "**/*.{test,spec}.*"];

export const pattern =
  /randomBytes\(32\)\.toString\("base64url"\)|createHash\("sha256"\)\s*\.update\(\s*[\w.]*[tT]oken\w*[,)]/g;
