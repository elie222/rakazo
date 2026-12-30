export const message =
  "Run Serializable transactions with `transaction(prisma, fn, { serializable: true })` from @rakazo/db (packages/db/src/database/transaction-retry.ts) so 40001 serialization conflicts are always retried.";

export const include = ["{apps,packages}/*/src/**/*.{ts,tsx,mts,cts}"];

export const exclude = [
  "**/*.{test,spec}.*",
  "packages/db/src/database/transaction-retry.ts",
  "packages/db/src/generated/**",
];

const SERIALIZABLE = /\bSerializable\b/;
const COMMENT = /^\s*(?:\/\/|\/?\*)/;

export function count(text) {
  if (!SERIALIZABLE.test(text)) return [];
  return text
    .split("\n")
    .flatMap((line, index) =>
      SERIALIZABLE.test(line) && !COMMENT.test(line)
        ? [{ line: index + 1, text: line.trim() }]
        : [],
    );
}
