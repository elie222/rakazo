import { isEvalFile, isTestFile } from "../file-kinds.mjs";

const SOURCE_LIMIT = 1000;

export const message = `Keep source files within ${SOURCE_LIMIT} lines. Existing oversized files cannot grow. Tests and evals are exempt. Split the file along its responsibilities; do not add it to the frozen list.`;

export const include = ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,astro,css,py,sh,swift,kt}"];

export const exclude = ["apps/www/src/i18n/**"];

/** Each excess line counts toward the baseline. They share one diagnostic. */
export function count(text, file) {
  if (isTestFile(file) || isEvalFile(file)) return [];
  let lines = text.endsWith("\n") || text === "" ? 0 : 1;
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) lines += 1;
  if (lines <= SOURCE_LIMIT) return [];
  return Array(lines - SOURCE_LIMIT).fill({
    line: SOURCE_LIMIT + 1,
    text: `${lines} lines, limit ${SOURCE_LIMIT}`,
  });
}
