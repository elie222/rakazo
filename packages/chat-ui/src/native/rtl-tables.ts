import { containsRtlLetter, tableTextDirection } from "../text-direction";

const DELIMITER_CELL = /^:?-{1,}:?$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const BLOCKQUOTE_PREFIX = /^( {0,3}(?:> ?)+)/;
const BLOCK_INTERRUPT = /^ {0,3}(?:#{1,6}(?:\s|$)|[-*+]\s|\d+[.)]\s)/;

function isThematicBreak(content: string): boolean {
  const trimmed = content.trim();
  if (trimmed.length < 3) return false;
  const marker = trimmed[0];
  if (marker !== "-" && marker !== "*" && marker !== "_") return false;
  let count = 0;
  for (const ch of trimmed) {
    if (ch === marker) count += 1;
    else if (ch !== " " && ch !== "\t") return false;
  }
  return count >= 3;
}

type FenceState = { char: "`" | "~"; length: number; prefix: string };

type PrefixedLine = { prefix: string; content: string };

function splitPrefix(line: string): PrefixedLine {
  const match = BLOCKQUOTE_PREFIX.exec(line);
  if (!match) return { prefix: "", content: line };
  const prefix = match[1] ?? "";
  return { prefix, content: line.slice(prefix.length) };
}

function isClosingFence(content: string, fence: FenceState): boolean {
  const trimmed = content.trimEnd();
  const match = /^ {0,3}(`{3,}|~{3,})$/.exec(trimmed);
  if (!match) return false;
  const run = match[1] ?? "";
  return run[0] === fence.char && run.length >= fence.length;
}

function openFence(prefix: string, content: string): FenceState | null {
  const match = FENCE_OPEN.exec(content);
  if (!match) return null;
  const run = match[1] ?? "";
  const char = run[0] as "`" | "~";
  // Backtick info strings cannot contain backticks in CommonMark.
  if (char === "`" && content.slice(match[0].length).includes("`")) return null;
  return { char, length: run.length, prefix };
}

/**
 * Where the last backtick run of each length starts, read in one pass so a line of many runs is
 * not rescanned for each of them.
 */
function lastBacktickRuns(text: string): Map<number, number> {
  const last = new Map<number, number>();
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "`") continue;
    let run = 1;
    while (text[i + run] === "`") run += 1;
    last.set(run, i);
    i += run - 1;
  }
  return last;
}

/**
 * Splits a GFM table row into trimmed cells, keeping escaped pipes (`\|`) and
 * pipes inside inline code spans intact. Returns null when the line has no
 * unescaped pipe outside code spans.
 */
function splitTableRow(content: string): string[] | null {
  const trimmed = content.trim();
  if (!trimmed.includes("|")) return null;

  const lastRun = lastBacktickRuns(trimmed);
  const cells: string[] = [];
  let current = "";
  let codeFenceLen = 0;
  let sawPipe = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (codeFenceLen > 0) {
      if (ch === "`") {
        let run = 1;
        while (trimmed[i + run] === "`") run += 1;
        current += trimmed.slice(i, i + run);
        i += run - 1;
        if (run === codeFenceLen) codeFenceLen = 0;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "\\" && i + 1 < trimmed.length) {
      current += trimmed.slice(i, i + 2);
      i += 1;
      continue;
    }

    if (ch === "`") {
      let run = 1;
      while (trimmed[i + run] === "`") run += 1;
      // Only open an inline code span if a matching closing run exists on the line.
      if ((lastRun.get(run) ?? -1) >= i + run) {
        codeFenceLen = run;
      }
      current += trimmed.slice(i, i + run);
      i += run - 1;
      continue;
    }

    if (ch === "|") {
      sawPipe = true;
      cells.push(current.trim());
      current = "";
      continue;
    }

    current += ch;
  }

  if (!sawPipe) return null;
  cells.push(current.trim());

  if (trimmed.startsWith("|")) cells.shift();
  if (trimmed.endsWith("|") && !endsWithEscapedPipe(trimmed)) cells.pop();

  return cells.length > 0 ? cells : null;
}

function endsWithEscapedPipe(text: string): boolean {
  if (!text.endsWith("|")) return false;
  let slashes = 0;
  for (let i = text.length - 2; i >= 0 && text[i] === "\\"; i -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 1;
}

/** Strips inline Markdown link/image targets (`[label](url)` -> `label`) in linear time. */
function visibleCellText(cell: string): string {
  let out = "";
  let i = 0;
  while (i < cell.length) {
    const ch = cell[i]!;
    const bracketStart = ch === "!" && cell[i + 1] === "[" ? i + 1 : ch === "[" ? i : -1;
    if (bracketStart !== -1) {
      const bracketEnd = cell.indexOf("]", bracketStart + 1);
      if (bracketEnd !== -1 && cell[bracketEnd + 1] === "(") {
        const parenEnd = cell.indexOf(")", bracketEnd + 2);
        if (parenEnd !== -1) {
          out += cell.slice(bracketStart + 1, bracketEnd);
          i = parenEnd + 1;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** A GFM table header row and its delimiter row, or null when the two lines start no table. */
function tableStart(header: string, delimiter: string) {
  const headerCells = splitTableRow(header);
  const delimiterCells = headerCells ? splitTableRow(delimiter) : null;
  if (
    !headerCells ||
    !delimiterCells ||
    delimiterCells.length !== headerCells.length ||
    !delimiterCells.every((cell) => DELIMITER_CELL.test(cell))
  )
    return null;
  return { headerCells, delimiterCells };
}

function applyDefaultAlignment(delimiter: string, direction: "rtl" | "ltr"): string {
  const startsColon = delimiter.startsWith(":");
  const endsColon = delimiter.endsWith(":");
  if (startsColon || endsColon) return delimiter;
  return direction === "rtl" ? `${delimiter}:` : `:${delimiter}`;
}

function formatTableRow(prefix: string, cells: readonly string[]): string {
  return `${prefix}| ${cells.join(" | ")} |`;
}

/**
 * Reverses GFM table columns (and sets default cell alignment) when a table's
 * reading direction differs from the native renderer's column layout direction.
 * Fenced code blocks are skipped unchanged.
 */
export function reorderRtlTables(markdown: string, nativeLayoutRtl: boolean): string {
  if (!markdown.includes("|")) return markdown;
  if (!nativeLayoutRtl && !containsRtlLetter(markdown)) return markdown;

  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.split(/\r?\n/);
  const output: string[] = [];
  let fence: FenceState | null = null;
  let changed = false;

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const { prefix, content } = splitPrefix(line);

    if (fence) {
      output.push(line);
      if (prefix === fence.prefix && isClosingFence(content, fence)) {
        fence = null;
      }
      i += 1;
      continue;
    }

    const opened = openFence(prefix, content);
    if (opened) {
      fence = opened;
      output.push(line);
      i += 1;
      continue;
    }

    const nextLine = lines[i + 1];
    if (nextLine !== undefined) {
      const next = splitPrefix(nextLine);
      if (next.prefix === prefix) {
        const start = tableStart(content, next.content);
        if (start) {
          const { headerCells, delimiterCells } = start;
          const bodyRows: string[][] = [];
          let end = i + 2;
          while (end < lines.length) {
            const candidate = splitPrefix(lines[end]!);
            if (candidate.prefix !== prefix) break;
            if (!candidate.content.trim()) break;
            if (openFence(candidate.prefix, candidate.content)) break;
            if (BLOCK_INTERRUPT.test(candidate.content) || isThematicBreak(candidate.content))
              break;
            const cells = splitTableRow(candidate.content);
            if (!cells) break;
            bodyRows.push(cells);
            end += 1;
          }

          const direction = tableTextDirection(
            headerCells.map(visibleCellText),
            bodyRows.map((row) => row.map(visibleCellText)),
          );
          const shouldReverse = (direction === "rtl") !== nativeLayoutRtl;

          if (shouldReverse) {
            changed = true;
            const colCount = headerCells.length;
            output.push(formatTableRow(prefix, [...headerCells].reverse()));
            output.push(
              formatTableRow(
                prefix,
                delimiterCells.map((cell) => applyDefaultAlignment(cell, direction)).reverse(),
              ),
            );
            for (const row of bodyRows) {
              const normalized =
                row.length === colCount
                  ? row
                  : row.length < colCount
                    ? [...row, ...Array<string>(colCount - row.length).fill("")]
                    : row.slice(0, colCount);
              output.push(formatTableRow(prefix, [...normalized].reverse()));
            }
          } else {
            for (let k = i; k < end; k += 1) output.push(lines[k]!);
          }

          i = end;
          continue;
        }
      }
    }

    output.push(line);
    i += 1;
  }

  return changed ? output.join(eol) : markdown;
}

const INDENTED_CODE = /^(?: {4}|\t)/;
const LIST_ITEM_MARKER = /^\s*(?:[-*+]|\d{1,9}[.)])[ \t]+/;

/** Plain paragraph text, which GFM lets a table header follow without a blank line. */
function isParagraphLine(content: string): boolean {
  return (
    content.trim() !== "" &&
    !BLOCK_INTERRUPT.test(content) &&
    !isThematicBreak(content) &&
    !FENCE_OPEN.test(content)
  );
}

/**
 * The native parser (md4c) starts a table only on the first line of a block, while GFM, as the
 * web renders it, also lets one follow a paragraph line. A blank line before such a header keeps
 * the table. Fenced and indented code is left unchanged.
 */
export function separateTables(markdown: string): string {
  if (!markdown.includes("|")) return markdown;

  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.split(/\r?\n/);
  const output: string[] = [];
  let fence: FenceState | null = null;
  // The table the previous line belongs to, so its rows are never read as prose.
  let table: { prefix: string; delimiterAt: number } | null = null;
  let changed = false;

  for (const [i, line] of lines.entries()) {
    const { prefix, content } = splitPrefix(line);
    if (fence) {
      if (prefix === fence.prefix && isClosingFence(content, fence)) fence = null;
      output.push(line);
      continue;
    }
    // A fence may also open on a list item's first line.
    fence = openFence(prefix, content.replace(LIST_ITEM_MARKER, ""));
    if (fence) table = null;
    // As in GFM, any line up to a blank line or another block continues the table.
    if (
      table &&
      (table.prefix !== prefix || (i !== table.delimiterAt && !isParagraphLine(content)))
    )
      table = null;
    const below: PrefixedLine | null =
      lines[i + 1] === undefined ? null : splitPrefix(lines[i + 1]!);
    if (
      !fence &&
      !table &&
      !INDENTED_CODE.test(content) &&
      below?.prefix === prefix &&
      tableStart(content, below.content)
    ) {
      const above: PrefixedLine | null = i > 0 ? splitPrefix(lines[i - 1]!) : null;
      if (above?.prefix === prefix && isParagraphLine(above.content)) {
        output.push(prefix.trimEnd());
        changed = true;
      }
      table = { prefix, delimiterAt: i + 1 };
    }
    output.push(line);
  }

  return changed ? output.join(eol) : markdown;
}
