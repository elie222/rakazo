import { trimEndChars } from "@rakazo/contracts";

const FENCE = /^[ \t]*(?:`{3,}[^`\n]*|~{3,}.*)$/gm;
const TABLE_ROW = /^\s*\|/;
/** A list, heading, quote or rule mark, or a number that may become one, with no text yet. */
const BARE_MARK = /^[\s>#*+_~`=-]*(?:\d{1,9}[.)]?|\[[ xX]?\]?)?$/;
/** A link still being written. The bound keeps unclosed brackets from rescanning the line. */
const OPEN_LINK = /!?\[([^\]]{0,400})(?:\](?:\([^)\s]*)?)?$/;

/**
 * A reply still being written can end inside a mark. Hold back marks whose text has not arrived
 * and close the ones that have some, so `**` never shows before the words it sets in bold and a
 * lone `-` never turns the line above it into a heading.
 */
export function settleMarkdown(text: string): string {
  if ((text.match(FENCE)?.length ?? 0) % 2) return text.replace(/\n[ \t]*[`~]*$/, "");
  const lines = text.split("\n");
  // A table row shows once it is whole, and the header once the rows begin.
  const rows = lines.length - 1 - lines.findLastIndex((line) => !TABLE_ROW.test(line));
  if (rows) return lines.slice(0, rows > 2 ? -1 : -rows).join("\n");
  const last = lines.pop() ?? "";
  if (!BARE_MARK.test(last)) lines.push(closeMarks(last));
  return lines.join("\n");
}

function closeMarks(source: string): string {
  const line = trimEndChars(source.replace(OPEN_LINK, "$1"), "*~` \t");
  const open: string[] = [];
  for (const { 0: mark, index } of line.matchAll(/`+|\*\*|\*|~~/g)) {
    const inCode = open.at(-1)?.startsWith("`");
    if (inCode && mark !== open.at(-1)) continue;
    const before = line[index - 1] ?? "";
    const opened = open.lastIndexOf(mark);
    if (opened >= 0 && /\S/.test(before)) open.splice(opened);
    // `2*3` is a product, not the start of italics.
    else if (
      /\S/.test(line[index + mark.length] ?? "") &&
      !(mark === "*" && /[\p{L}\p{N}]/u.test(before))
    )
      open.push(mark);
  }
  return line + open.reverse().join("");
}
