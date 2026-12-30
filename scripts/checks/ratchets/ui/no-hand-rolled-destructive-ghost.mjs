export const message =
  'Do not hand-style hover destructive tints on a ghost button. Use Button variant="destructive-ghost" from @rakazo/ui-web so hover, press, focus, and dark-mode tints stay consistent.';

export const include = ["apps/web/src/**/*.{ts,tsx}"];

export const exclude = ["**/*.{test,spec}.*"];

const hoverBg = /\bhover:bg-destructive\/\d+\b/;
const hoverText = /\bhover:text-destructive\b/;

export function count(text) {
  const hits = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (hoverBg.test(line) && hoverText.test(line)) {
      hits.push({ line: i + 1, text: line.trim() });
    }
  }
  return hits;
}
