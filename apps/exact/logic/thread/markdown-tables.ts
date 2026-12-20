/** A stretch of a message's Markdown: prose the Markdown reader draws, or a table drawn as one. */
type Segment = { text: string } | { table: string[][] };

const FENCE = /^\s*(```|~~~)/;
const DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** A table line's cells: outer pipes dropped, an escaped pipe kept as a pipe. */
function cells(line: string): string[] {
  const inner = line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "");
  return inner.split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));
}

/**
 * Splits Markdown at its tables, which the Markdown reader shows as raw pipes. A table is a line
 * with a pipe over a delimiter line of the same width; one inside a code fence is left as text.
 */
export function splitTables(markdown: string): Segment[] {
  const lines = markdown.split("\n");
  const segments: Segment[] = [];
  let prose: string[] = [];
  let fenced = false;
  const flush = () => {
    const text = prose.join("\n").trim();
    if (text) segments.push({ text });
    prose = [];
  };
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at] ?? "";
    if (FENCE.test(line)) fenced = !fenced;
    const below = lines[at + 1] ?? "";
    const opens =
      !fenced &&
      line.includes("|") &&
      below.includes("-") &&
      DELIMITER.test(below) &&
      cells(line).length === cells(below).length;
    if (!opens) {
      prose.push(line);
      continue;
    }
    const head = cells(line);
    const table = [head];
    at += 2;
    while (
      at < lines.length &&
      (lines[at] ?? "").trim() !== "" &&
      (lines[at] ?? "").includes("|")
    ) {
      // A short row is padded and a long one cut, as Markdown tables are read.
      const row = cells(lines[at] ?? "").slice(0, head.length);
      table.push([...row, ...Array<string>(head.length - row.length).fill("")]);
      at += 1;
    }
    at -= 1;
    flush();
    segments.push({ table });
  }
  flush();
  return segments;
}
