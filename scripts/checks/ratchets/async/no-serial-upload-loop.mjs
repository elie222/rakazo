export const message =
  "Do not resize or upload attachments sequentially inside a loop. Run prepareImage and uploadArtifactFile concurrently with Promise.all so multi-attachment sends finish in one round trip.";

export const include = [
  "apps/web/src/**/*.{ts,tsx}",
  "apps/mobile/{app,components,lib}/**/*.{ts,tsx}",
];

export const exclude = ["**/*.{test,spec}.*"];

const LOOP_HEADER = /\b(?:for|while)\s*\([^)]*\)\s*\{/g;
const SERIAL_UPLOAD = /\bawait\s+(?:prepareImage|uploadArtifactFile)\s*\(/;

export function count(text) {
  const hits = [];
  for (const match of text.matchAll(LOOP_HEADER)) {
    let depth = 1;
    let index = match.index + match[0].length;
    while (index < text.length && depth > 0) {
      const ch = text[index];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      index++;
    }
    const body = text.slice(match.index, index);
    const hit = body.match(SERIAL_UPLOAD);
    if (!hit) continue;
    const line = text.slice(0, match.index + (hit.index ?? 0)).split("\n").length;
    hits.push({ line, text: text.split("\n")[line - 1].trim() });
  }
  return hits;
}
