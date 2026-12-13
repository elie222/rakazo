const FENCE = /^\s*(```|~~~)/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const NUMBERED = /^(\s*)(\d+)[.)]\s+(.*)$/;
const NBSP = " ";

/**
 * Rewrites Markdown lists as plain lines with their own markers. The Markdown reader indents a
 * list far from its bubble's edge and has no setting for it, so each item becomes a line that
 * starts at the edge, ends in a hard break, and steps in once per level of nesting. A list
 * inside a code fence is left as written.
 */
export function flattenLists(markdown: string): string {
  let fenced = false;
  return markdown
    .split("\n")
    .map((line) => {
      if (FENCE.test(line)) fenced = !fenced;
      if (fenced) return line;
      const bullet = BULLET.exec(line);
      const numbered = bullet ? null : NUMBERED.exec(line);
      if (!bullet && !numbered) return line;
      const indent = NBSP.repeat(2 * Math.floor(((bullet ?? numbered)?.[1] ?? "").length / 2) * 2);
      const body = bullet
        ? `•${NBSP}${NBSP}${bullet[2]}`
        : `${numbered?.[2]}\\.${NBSP}${numbered?.[3]}`;
      return `${indent}${body}  `;
    })
    .join("\n");
}

/** The marker this renderer added does not belong to the message's quoted text. */
export function withoutFlattenedListMarkers(selection: string): string {
  return selection.replace(/^\u00a0*(?:•|\d*\.)\u00a0+/gm, "").trim();
}
