const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const SEPARATORS = ["\r\n\r\n", "\n\n", "\r\n", "\n", " "] as const;
const COMBINING_START = /^\p{M}/u;

function findSafeBreak(
  window: string,
  remaining: string,
  minBreak: number,
): { cut: number; separator: number } | null {
  for (const sep of SEPARATORS) {
    let searchFrom = window.length - sep.length;
    while (searchFrom >= minBreak) {
      const idx = window.lastIndexOf(sep, searchFrom);
      if (idx < minBreak || idx <= 0) break;
      const isHalfCrlf = sep === "\n" && remaining[idx - 1] === "\r";
      const detachesMark = COMBINING_START.test(remaining.slice(idx + sep.length));
      if (!isHalfCrlf && !detachesMark) {
        return { cut: idx, separator: sep.length };
      }
      searchFrom = idx - 1;
    }
  }
  return null;
}

/**
 * Splits plain text into verbatim chunks within `limit` measured units (UTF-16 length by default,
 * or GSM-7 septets when a custom `measure` is provided) without breaking grapheme clusters or
 * re-serializing Markdown syntax.
 */
export function splitPlainText(
  body: string,
  limit: number,
  measure: (text: string) => number = (text) => text.length,
): string[] {
  if (!body.trim()) return [];
  if (measure(body) <= limit) return [body];
  const parts: string[] = [];
  let remaining = body;
  while (measure(remaining) > limit) {
    // Find the longest grapheme-safe prefix whose measured length fits within `limit`.
    let maxCut = 0;
    let units = 0;
    for (const { segment } of graphemes.segment(remaining)) {
      const segUnits = measure(segment);
      if (units + segUnits > limit) break;
      units += segUnits;
      maxCut += segment.length;
    }
    if (maxCut === 0) {
      // Single grapheme exceeds limit; fall back to code-point slicing so chunks stay within
      // `limit` without splitting UTF-16 surrogate pairs.
      const first = graphemes.segment(remaining)[Symbol.iterator]().next().value;
      const cluster = first ? first.segment : remaining;
      let clusterUnits = 0;
      for (const cp of cluster) {
        const cpUnits = measure(cp);
        if (maxCut > 0 && clusterUnits + cpUnits > limit) break;
        clusterUnits += cpUnits;
        maxCut += cp.length;
        if (clusterUnits >= limit) break;
      }
    }
    const window = remaining.slice(0, maxCut);
    const minBreak = Math.floor(maxCut * 0.5);
    const safeBreak = findSafeBreak(window, remaining, minBreak);
    const chunk = safeBreak ? remaining.slice(0, safeBreak.cut) : remaining.slice(0, maxCut);
    if (chunk.trim().length > 0) parts.push(chunk);
    remaining = safeBreak
      ? remaining.slice(safeBreak.cut + safeBreak.separator)
      : remaining.slice(maxCut);
  }
  if (remaining.trim().length > 0) parts.push(remaining);
  return parts;
}
