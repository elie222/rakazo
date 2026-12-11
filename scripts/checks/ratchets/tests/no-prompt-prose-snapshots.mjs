export const message =
  "Do not snapshot prompt prose in unit tests. Test prompt-building logic, escaping, or conditional inclusion instead; evaluate prompt wording with evals (pnpm test:evals:compare).";

export const include = ["{packages,apps}/**/*.test.{ts,tsx}"];

const promptImport = /from\s+["'][^"']*\.prompt(?:\.[jt]s)?["']/;
const snapshotCall = /\.(?:toMatchInlineSnapshot|toMatchSnapshot)\(/g;

export function count(text, file) {
  if (!file.endsWith(".prompt.test.ts") && !promptImport.test(text)) return [];
  const hits = [];
  for (const match of text.matchAll(snapshotCall)) {
    const line = text.slice(0, match.index).split("\n").length;
    hits.push({ line, text: text.split("\n")[line - 1].trim() });
  }
  return hits;
}
