import { containsRtlLetter, tableTextDirection } from "../text-direction";

const DELIMITER_CELL = /^:?-{1,}:?$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const LIST_MARKER_PREFIX = /^(?: {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+)+/;
// Each nested marker allows three spaces of indentation after the optional quote space.
const BLOCKQUOTE_PREFIX = /^( {0,3}>(?: {0,4}>)* ?)/;
const BLOCK_INTERRUPT = /^ {0,3}(?:#{1,6}(?:\s|$)|[-*+]\s|\d+[.)]\s)/;
const INDENTED_CODE = /^(?: {4}|\t)/;
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;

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

type FenceState = { char: "`" | "~"; length: number; depth: number; indent: number };

function leadingSpaces(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === " ") count += 1;
    else if (text[i] === "\t") count += 4;
    else break;
  }
  return count;
}

function splitPrefix(line: string): { prefix: string; content: string } {
  const match = BLOCKQUOTE_PREFIX.exec(line);
  if (!match) return { prefix: "", content: line };
  const prefix = match[1] ?? "";
  return { prefix, content: line.slice(prefix.length) };
}

function quoteDepth(prefix: string): number {
  return prefix.split(">").length - 1;
}

function isClosingFence(content: string, fence: FenceState): boolean {
  let body = content;
  if (fence.indent > 0) {
    let i = 0;
    let cols = 0;
    while (i < body.length && cols < fence.indent) {
      if (body[i] === " ") cols += 1;
      else if (body[i] === "\t") cols += 4;
      else break;
      i += 1;
    }
    body = body.slice(i);
  }
  const trimmed = body.trimEnd();
  const match = /^ {0,3}(`{3,}|~{3,})$/.exec(trimmed);
  if (!match) return false;
  const run = match[1] ?? "";
  return run[0] === fence.char && run.length >= fence.length;
}

function openFence(prefix: string, content: string): FenceState | null {
  let indent = 0;
  let candidate = content;
  let match = FENCE_OPEN.exec(candidate);
  if (!match) {
    const listPrefix = LIST_MARKER_PREFIX.exec(content);
    if (!listPrefix) return null;
    indent = listPrefix[0].length;
    candidate = content.slice(indent);
    match = FENCE_OPEN.exec(candidate);
    if (!match) return null;
  }
  const run = match[1] ?? "";
  const char = run[0] as "`" | "~";
  // Backtick info strings cannot contain backticks in CommonMark.
  if (char === "`" && candidate.slice(match[0].length).includes("`")) return null;
  return { char, length: run.length, depth: quoteDepth(prefix), indent };
}

/**
 * Splits a GFM table row into trimmed cells, keeping escaped pipes (`\|`) and
 * pipes inside inline code spans intact. Returns null when the line has no
 * unescaped pipe outside code spans.
 */
function hasExactBacktickRun(text: string, from: number, length: number): boolean {
  for (let i = from; i < text.length; i += 1) {
    if (text[i] !== "`") continue;
    let run = 1;
    while (text[i + run] === "`") run += 1;
    if (run === length) return true;
    i += run - 1;
  }
  return false;
}

function splitTableRow(content: string): string[] | null {
  const trimmed = content.trim();
  if (!trimmed.includes("|")) return null;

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
      if (hasExactBacktickRun(trimmed, i + run, run)) {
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

function applyDefaultAlignment(delimiter: string, direction: "rtl" | "ltr"): string {
  const startsColon = delimiter.startsWith(":");
  const endsColon = delimiter.endsWith(":");
  if (startsColon || endsColon) return delimiter;
  return direction === "rtl" ? `${delimiter}:` : `:${delimiter}`;
}

function formatTableRow(prefix: string, cells: readonly string[]): string {
  return `${prefix}| ${cells.join(" | ")} |`;
}

type ParsedTable = {
  headerCells: string[];
  delimiterCells: string[];
  bodyRows: string[][];
  end: number;
};

function parseTableAt(
  lines: readonly string[],
  start: number,
  prefix: string,
  content: string,
): ParsedTable | null {
  const nextLine = lines[start + 1];
  if (nextLine === undefined) return null;
  const next = splitPrefix(nextLine);
  if (next.prefix !== prefix) return null;
  if (INDENTED_CODE.test(content) || INDENTED_CODE.test(next.content)) return null;

  const headerCells = splitTableRow(content);
  const delimiterCells = headerCells ? splitTableRow(next.content) : null;
  if (
    !headerCells ||
    !delimiterCells ||
    delimiterCells.length !== headerCells.length ||
    !delimiterCells.every((cell) => DELIMITER_CELL.test(cell))
  ) {
    return null;
  }

  const bodyRows: string[][] = [];
  let end = start + 2;
  while (end < lines.length) {
    const candidate = splitPrefix(lines[end]!);
    if (candidate.prefix !== prefix) break;
    if (!candidate.content.trim()) break;
    if (openFence(candidate.prefix, candidate.content)) break;
    if (BLOCK_INTERRUPT.test(candidate.content) || isThematicBreak(candidate.content)) break;
    const cells = splitTableRow(candidate.content);
    if (!cells) break;
    bodyRows.push(cells);
    end += 1;
  }

  return { headerCells, delimiterCells, bodyRows, end };
}

const MAY_HOLD_TABLE = /^[^\n]*\|[^\n]*-|^[^\n]*-[^\n]*\|/m;

/**
 * Inserts a blank line before a GFM table header that immediately follows a
 * paragraph line. `react-native-enriched-markdown` (md4c) only recognizes a
 * table delimiter row on the second line of a block, so without a blank line
 * the table renders as raw pipe text.
 */
export function separateTablesFromParagraphs(markdown: string): string {
  if (!MAY_HOLD_TABLE.test(markdown)) return markdown;

  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.split(/\r?\n/);
  const output: string[] = [];
  let fence: FenceState | null = null;
  let inParagraph = false;
  let changed = false;

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const { prefix, content } = splitPrefix(line);

    if (
      fence &&
      (quoteDepth(prefix) < fence.depth ||
        (fence.indent > 0 && content.trim() !== "" && leadingSpaces(content) < fence.indent))
    ) {
      fence = null;
    }
    if (fence) {
      output.push(line);
      if (quoteDepth(prefix) === fence.depth && isClosingFence(content, fence)) {
        fence = null;
      }
      inParagraph = false;
      i += 1;
      continue;
    }

    const opened = openFence(prefix, content);
    if (opened) {
      fence = opened;
      output.push(line);
      inParagraph = false;
      i += 1;
      continue;
    }

    if (prefix === "") {
      const table = parseTableAt(lines, i, prefix, content);
      if (table) {
        if (inParagraph) {
          output.push("");
          changed = true;
        }
        for (let k = i; k < table.end; k += 1) output.push(lines[k]!);
        inParagraph = false;
        i = table.end;
        continue;
      }
    }

    output.push(line);
    const indented = INDENTED_CODE.test(content);
    if (
      prefix !== "" ||
      !content.trim() ||
      (!inParagraph && indented) ||
      ATX_HEADING.test(content) ||
      (!indented && isThematicBreak(content)) ||
      (inParagraph && SETEXT_UNDERLINE.test(content))
    ) {
      inParagraph = false;
    } else {
      inParagraph = true;
    }
    i += 1;
  }

  return changed ? output.join(eol) : markdown;
}

/**
 * Reverses GFM table columns (and sets default cell alignment) when a table's
 * reading direction differs from the native renderer's column layout direction.
 * Fenced code blocks are skipped unchanged.
 */
export function reorderRtlTables(markdown: string, nativeLayoutRtl: boolean): string {
  if (!MAY_HOLD_TABLE.test(markdown)) return markdown;
  if (!nativeLayoutRtl && !containsRtlLetter(markdown)) return markdown;

  const eol = markdown.includes("\r\n") ? "\r\n" : "\n";
  const lines = markdown.split(/\r?\n/);
  const output: string[] = [];
  let fence: FenceState | null = null;
  let changed = false;

  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const { prefix, content } = splitPrefix(line);

    // A quoted fence ends with its container. Spaces after quote markers are optional.
    if (
      fence &&
      (quoteDepth(prefix) < fence.depth ||
        (fence.indent > 0 && content.trim() !== "" && leadingSpaces(content) < fence.indent))
    ) {
      fence = null;
    }
    if (fence) {
      output.push(line);
      if (quoteDepth(prefix) === fence.depth && isClosingFence(content, fence)) {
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

    const table = parseTableAt(lines, i, prefix, content);
    if (table) {
      const { headerCells, delimiterCells, bodyRows, end } = table;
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

    output.push(line);
    i += 1;
  }

  return changed ? output.join(eol) : markdown;
}
