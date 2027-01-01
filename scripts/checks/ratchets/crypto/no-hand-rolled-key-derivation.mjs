export const message =
  'Do not derive a purpose key with createHmac(...).update("<label>") by hand. Use deriveKey(root, label) from @rakazo/core/node/signed-token, and signedToken(key, schema, expiresAt) for a signed, expiring value.';

export const include = ["{apps,packages,infra}/**/*.{ts,tsx,mts}"];

export const exclude = ["packages/core/src/node/signed-token.ts", "**/*.{test,spec}.*"];

export const pattern = /createHmac\("sha256",[^)]*\)\s*\.update\("[^"]*"\)/g;
