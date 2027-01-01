export const message =
  "Do not call createCipheriv or createDecipheriv directly. Use sealAesGcm and openAesGcm from @rakazo/core/node/aes-gcm, passing the layout your stored data uses: they check lengths, fix the tag at 128 bits and return null for a forged or truncated envelope.";

export const include = ["{apps,packages,infra}/**/*.{ts,tsx,mts}"];

export const exclude = ["packages/core/src/node/aes-gcm.ts", "**/*.{test,spec}.*"];

export const pattern = /\bcreate(?:Cipher|Decipher)iv\(/g;
