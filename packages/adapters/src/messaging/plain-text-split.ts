const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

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
      // Single grapheme exceeds limit; take it whole to guarantee forward progress.
      const first = graphemes.segment(remaining)[Symbol.iterator]().next().value;
      maxCut = first ? first.segment.length : 1;
    }
    const window = remaining.slice(0, maxCut);
    const minBreak = Math.floor(maxCut * 0.5);
    const paraBreak = window.lastIndexOf("\n\n");
    const lineBreak = window.lastIndexOf("\n");
    const spaceBreak = window.lastIndexOf(" ");
    let cut = -1;
    let separator = 0;
    if (paraBreak >= minBreak) {
      cut = paraBreak;
      separator = 2;
    } else if (lineBreak >= minBreak) {
      cut = lineBreak;
      separator = 1;
    } else if (spaceBreak >= minBreak) {
      cut = spaceBreak;
      separator = 1;
    }
    if (cut > 0) {
      parts.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut + separator);
    } else {
      parts.push(remaining.slice(0, maxCut));
      remaining = remaining.slice(maxCut);
    }
  }
  if (remaining.length > 0) parts.push(remaining);
  return parts;
}
