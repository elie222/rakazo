// Splits Markdown into literal code segments (fenced, indented, inline) and prose segments.

type Segment = { type: "code" | "prose"; value: string };

export function isEscaped(str: string, index: number): boolean {
  let bs = 0;
  for (let k = index - 1; k >= 0 && str[k] === "\\"; k--) bs++;
  return bs % 2 === 1;
}

function leadingIndent(rawLine: string): { col: number; index: number } {
  let col = 0;
  let index = 0;
  while (index < rawLine.length) {
    const ch = rawLine[index];
    if (ch === " ") col += 1;
    else if (ch === "\t") col += 4 - (col % 4);
    else break;
    index++;
  }
  return { col, index };
}

type ThematicBreakCache = { dashNonMarker: number; starNonMarker: number };

function findLastNonMarker(rawLine: string, marker: "-" | "*"): number {
  for (let k = rawLine.length - 1; k >= 0; k--) {
    const c = rawLine[k];
    if (c !== marker && c !== " " && c !== "\t") return k;
  }
  return -1;
}

function isThematicBreakAt(
  rawLine: string,
  index: number,
  marker: "-" | "*",
  cache: ThematicBreakCache,
): boolean {
  let nonMarker = marker === "-" ? cache.dashNonMarker : cache.starNonMarker;
  if (nonMarker === -2) {
    nonMarker = findLastNonMarker(rawLine, marker);
    if (marker === "-") cache.dashNonMarker = nonMarker;
    else cache.starNonMarker = nonMarker;
  }
  if (nonMarker >= index) return false;
  let count = 0;
  for (let k = index; k < rawLine.length; k++) {
    if (rawLine[k] === marker) {
      count++;
      if (count >= 3) return true;
    }
  }
  return false;
}

function parseListMarker(
  rawLine: string,
  col: number,
  index: number,
  breakCache: ThematicBreakCache,
): { contentCol: number; afterCol: number; afterIndex: number } | null {
  const ch = rawLine[index];
  if (!ch) return null;
  let markerEnd = index;
  if (ch === "-" || ch === "+" || ch === "*") {
    if ((ch === "-" || ch === "*") && isThematicBreakAt(rawLine, index, ch, breakCache)) {
      return null;
    }
    markerEnd = index + 1;
  } else if (ch >= "0" && ch <= "9") {
    let digits = 0;
    while (markerEnd < rawLine.length && rawLine[markerEnd]! >= "0" && rawLine[markerEnd]! <= "9") {
      markerEnd++;
      digits++;
      if (digits > 9) return null;
    }
    const delim = rawLine[markerEnd];
    if (delim !== "." && delim !== ")") return null;
    markerEnd++;
  } else {
    return null;
  }
  const markerEndCol = col + (markerEnd - index);
  if (markerEnd === rawLine.length) {
    return { contentCol: markerEndCol + 1, afterCol: markerEndCol + 1, afterIndex: markerEnd };
  }
  if (rawLine[markerEnd] !== " " && rawLine[markerEnd] !== "\t") return null;

  let afterCol = markerEndCol;
  let j = markerEnd;
  while (j < rawLine.length) {
    if (rawLine[j] === " ") afterCol += 1;
    else if (rawLine[j] === "\t") afterCol += 4 - (afterCol % 4);
    else break;
    j++;
  }
  const spaceCols = afterCol - markerEndCol;
  const contentCol = j === rawLine.length || spaceCols >= 5 ? markerEndCol + 1 : afterCol;
  return { contentCol, afterCol, afterIndex: j };
}

export function stripQuotePrefixes(rawLine: string): { index: number; depth: number } {
  let i = 0;
  let depth = 0;
  // Strip nested blockquote prefixes linearly without nested regex quantifiers.
  while (i < rawLine.length) {
    let j = i;
    while (j < rawLine.length && (rawLine[j] === " " || rawLine[j] === "\t")) j++;
    if (rawLine[j] !== ">") break;
    depth++;
    j++;
    if (j < rawLine.length && (rawLine[j] === " " || rawLine[j] === "\t")) j++;
    i = j;
  }
  return { index: i, depth };
}

/** Matches optional leading blockquote markers and inline whitespace in a slice linearly. */
export function matchLineQuotePrefix(
  str: string,
  lineStart: number,
  end: number,
): { atLineStart: boolean; quotePrefix: string } {
  let i = lineStart;
  while (i < end && (str[i] === " " || str[i] === "\t")) i++;
  if (i === end) return { atLineStart: true, quotePrefix: "" };
  let quoteEnd = -1;
  while (i < end && str[i] === ">") {
    i++;
    if (i < end && (str[i] === " " || str[i] === "\t")) i++;
    quoteEnd = i;
  }
  while (i < end && (str[i] === " " || str[i] === "\t")) i++;
  if (i !== end) return { atLineStart: false, quotePrefix: "" };
  return {
    atLineStart: true,
    quotePrefix: quoteEnd === -1 ? "" : str.slice(lineStart, quoteEnd),
  };
}

function matchFenceLine(
  rawLine: string,
  baseCol = 0,
): { marker: string; len: number; info: string; quoteDepth: number } | null {
  const { index: start, depth: quoteDepth } = stripQuotePrefixes(rawLine);
  let i = start;
  const maxIndent = quoteDepth > 0 ? 3 : baseCol + 3;
  let indent = 0;
  while (i < rawLine.length && indent < maxIndent) {
    if (rawLine[i] === " ") indent += 1;
    else if (rawLine[i] === "\t") indent += 4 - (indent % 4);
    else break;
    i++;
  }
  if (indent > maxIndent) return null;
  const marker = rawLine[i];
  if (marker !== "`" && marker !== "~") return null;
  let end = i;
  while (end < rawLine.length && rawLine[end] === marker) end++;
  const len = end - i;
  if (len < 3) return null;
  return { marker, len, info: rawLine.slice(end), quoteDepth };
}

type SplitCodeResult = {
  segments: Segment[];
  hasOpenFence: boolean;
  hasUnmatchedBacktick: boolean;
};

export function splitCodeAndProseDetailed(text: string): SplitCodeResult {
  if (!text) return { segments: [], hasOpenFence: false, hasUnmatchedBacktick: false };
  // CommonMark fenced, indented, and inline code all require at least one of these markers.
  if (
    !text.includes("`") &&
    !text.includes("~") &&
    !text.includes("    ") &&
    !text.includes("\t")
  ) {
    return {
      segments: [{ type: "prose", value: text }],
      hasOpenFence: false,
      hasUnmatchedBacktick: false,
    };
  }

  const blocks: Segment[] = [];
  let proseBuf = "";
  let codeBuf = "";
  let openFence: { marker: string; len: number; baseCol: number; quoteDepth: number } | null = null;
  let inIndentedCode = false;
  let indentedCodeMinCol = 4;
  let prevBlankOrCode = true;
  const listStack: number[] = [];

  const flushProse = () => {
    if (proseBuf) {
      blocks.push({ type: "prose", value: proseBuf });
      proseBuf = "";
    }
  };
  const flushCode = () => {
    if (codeBuf) {
      blocks.push({ type: "code", value: codeBuf });
      codeBuf = "";
    }
  };

  let linePos = 0;
  while (linePos < text.length) {
    const nl = text.indexOf("\n", linePos);
    const nextPos = nl === -1 ? text.length : nl + 1;
    const line = text.slice(linePos, nextPos);
    linePos = nextPos;

    let rawEnd = line.length;
    if (rawEnd > 0 && line[rawEnd - 1] === "\n") rawEnd--;
    if (rawEnd > 0 && line[rawEnd - 1] === "\r") rawEnd--;
    const rawLine = rawEnd === line.length ? line : line.slice(0, rawEnd);
    const { col, index } = leadingIndent(rawLine);
    const isBlank = index === rawLine.length;

    if (openFence) {
      const containerEnded =
        (openFence.baseCol > 0 && !isBlank && col < openFence.baseCol) ||
        (openFence.quoteDepth > 0 && stripQuotePrefixes(rawLine).depth < openFence.quoteDepth);
      if (containerEnded) {
        flushCode();
        openFence = null;
        prevBlankOrCode = true;
      } else {
        codeBuf += line;
        const fence = matchFenceLine(rawLine, openFence.baseCol);
        if (
          fence &&
          fence.quoteDepth === openFence.quoteDepth &&
          fence.marker === openFence.marker &&
          fence.len >= openFence.len &&
          fence.info.trim() === ""
        ) {
          flushCode();
          openFence = null;
          prevBlankOrCode = true;
        }
        continue;
      }
    }

    if (inIndentedCode) {
      if (isBlank || col >= indentedCodeMinCol) {
        codeBuf += line;
        continue;
      }
      flushCode();
      inIndentedCode = false;
      prevBlankOrCode = false;
    }

    if (isBlank) {
      proseBuf += line;
      prevBlankOrCode = true;
      continue;
    }

    while (listStack.length > 0 && col < listStack.at(-1)!) listStack.pop();
    const baseCol = listStack.at(-1) ?? 0;

    if (prevBlankOrCode && col >= baseCol + 4) {
      flushProse();
      inIndentedCode = true;
      indentedCodeMinCol = baseCol + 4;
      codeBuf = line;
      continue;
    }

    const fence = matchFenceLine(rawLine, baseCol);
    if (fence && !(fence.marker === "`" && fence.info.includes("`"))) {
      flushProse();
      openFence = { marker: fence.marker, len: fence.len, baseCol, quoteDepth: fence.quoteDepth };
      codeBuf = line;
      continue;
    }

    let curCol = col;
    let curIdx = index;
    let curBase = baseCol;
    let startedList = false;
    const breakCache: ThematicBreakCache = { dashNonMarker: -2, starNonMarker: -2 };
    while (curCol - curBase <= 3) {
      const item = parseListMarker(rawLine, curCol, curIdx, breakCache);
      if (!item) break;
      listStack.push(item.contentCol);
      curBase = item.contentCol;
      curCol = item.afterCol;
      curIdx = item.afterIndex;
      startedList = true;
    }
    if (startedList) {
      if (curIdx < rawLine.length && curCol >= curBase + 4) {
        flushProse();
        inIndentedCode = true;
        indentedCodeMinCol = curBase + 4;
        codeBuf = line;
        continue;
      }
      const itemFence = matchFenceLine(rawLine.slice(curIdx), 0);
      if (itemFence && !(itemFence.marker === "`" && itemFence.info.includes("`"))) {
        flushProse();
        openFence = {
          marker: itemFence.marker,
          len: itemFence.len,
          baseCol: curBase,
          quoteDepth: itemFence.quoteDepth,
        };
        codeBuf = line;
        continue;
      }
    }

    proseBuf += line;
    prevBlankOrCode = false;
  }
  const hasOpenFence = openFence !== null;
  if (openFence || inIndentedCode) flushCode();
  flushProse();

  const out: Segment[] = [];
  let hasUnmatchedBacktick = false;
  for (const blk of blocks) {
    if (blk.type === "code" || !blk.value.includes("`")) {
      out.push(blk);
      continue;
    }
    const s = blk.value;
    let i = 0;
    let segStart = 0;
    const unmatchedTickLens = new Set<number>();
    while (i < s.length) {
      const nextTick = s.indexOf("`", i);
      if (nextTick === -1) break;
      i = nextTick;
      if (isEscaped(s, i)) {
        i++;
        continue;
      }
      let tickEnd = i;
      while (tickEnd < s.length && s[tickEnd] === "`") tickEnd++;
      const tickLen = tickEnd - i;
      let closeIdx = -1;
      if (!unmatchedTickLens.has(tickLen)) {
        const delim = "`".repeat(tickLen);
        let search = tickEnd;
        while (search < s.length) {
          const found = s.indexOf(delim, search);
          if (found === -1) break;
          const beforeOk = found === 0 || s[found - 1] !== "`";
          const afterOk = found + tickLen >= s.length || s[found + tickLen] !== "`";
          if (beforeOk && afterOk) {
            closeIdx = found;
            break;
          }
          search = found + tickLen;
          while (search < s.length && s[search] === "`") search++;
        }
        if (closeIdx === -1) unmatchedTickLens.add(tickLen);
      }
      if (closeIdx !== -1) {
        if (i > segStart) out.push({ type: "prose", value: s.slice(segStart, i) });
        out.push({ type: "code", value: s.slice(i, closeIdx + tickLen) });
        i = closeIdx + tickLen;
        segStart = i;
        continue;
      }
      hasUnmatchedBacktick = true;
      i = tickEnd;
    }
    if (segStart < s.length) out.push({ type: "prose", value: s.slice(segStart) });
  }
  return { segments: out, hasOpenFence, hasUnmatchedBacktick };
}
