export const message =
  "Take row locks with `lockRows` from @rakazo/db (packages/db/src/database/row-locks.ts), which locks in the one shared order. Add the table to its order list instead of writing FOR UPDATE or FOR SHARE by hand.";

export const include = ["{apps,packages}/*/src/**/*.{ts,tsx,mts,cts}"];

export const exclude = ["**/*.{test,spec}.*", "packages/db/src/database/row-locks.ts"];

const ROW_LOCK = /\bFOR\s+(?:NO\s+KEY\s+UPDATE|UPDATE|KEY\s+SHARE|SHARE)\b/;
const COMMENT = /^\s*(?:\/\/|\/?\*)/;

export function count(text) {
  if (!ROW_LOCK.test(text)) return [];
  return text
    .split("\n")
    .flatMap((line, index) =>
      ROW_LOCK.test(line) && !COMMENT.test(line) ? [{ line: index + 1, text: line.trim() }] : [],
    );
}
