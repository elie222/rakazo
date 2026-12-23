// Lightweight LaTeX-to-Unicode renderer for native mobile Markdown views (no WebView or font bundle).

import {
  BLACKBOARD_MAP,
  CALLIGRAPHIC_MAP,
  COMBINING_ACCENTS,
  LITERAL_TEXT_WRAPPERS,
  NEGATED_MAP,
  SKIP_ARG_COMMANDS,
  SUB_MAP,
  SUP_MAP,
  SYMBOL_MAP,
  TEXT_WRAPPERS,
} from "./native-math-symbols";

const MAX_EQUATION_LENGTH = 4096;
const MAX_RECURSION_DEPTH = 32;

type Segment = { type: "code" | "prose"; value: string };

function isEscaped(str: string, index: number): boolean {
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

function parseListMarker(
  rawLine: string,
  col: number,
  index: number,
): { contentCol: number; afterCol: number; afterIndex: number } | null {
  const ch = rawLine[index];
  if (!ch) return null;
  let markerEnd = index;
  if (ch === "-" || ch === "+" || ch === "*") {
    if (ch === "-" || ch === "*") {
      let count = 0;
      let onlyMarker = true;
      for (let k = index; k < rawLine.length; k++) {
        const c = rawLine[k];
        if (c === ch) count++;
        else if (c !== " " && c !== "\t") {
          onlyMarker = false;
          break;
        }
      }
      if (onlyMarker && count >= 3) return null;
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

function matchFenceLine(
  rawLine: string,
  baseCol = 0,
): { marker: string; len: number; info: string } | null {
  let i = 0;
  let quoted = false;
  // Strip nested blockquote prefixes linearly without nested regex quantifiers.
  while (i < rawLine.length) {
    let j = i;
    while (j < rawLine.length && (rawLine[j] === " " || rawLine[j] === "\t")) j++;
    if (rawLine[j] !== ">") break;
    quoted = true;
    j++;
    if (j < rawLine.length && (rawLine[j] === " " || rawLine[j] === "\t")) j++;
    i = j;
  }
  const maxIndent = quoted ? 3 : baseCol + 3;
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
  return { marker, len, info: rawLine.slice(end) };
}

function splitCodeAndProse(text: string): Segment[] {
  const lines = text.split(/(?<=\n)/);
  const blocks: Segment[] = [];
  let proseBuf = "";
  let codeBuf = "";
  let openFence: { marker: string; len: number; baseCol: number } | null = null;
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

  for (const line of lines) {
    const rawLine = line.replace(/\r?\n$/, "");
    if (openFence) {
      codeBuf += line;
      const fence = matchFenceLine(rawLine, openFence.baseCol);
      if (
        fence &&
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

    const { col, index } = leadingIndent(rawLine);
    const isBlank = index === rawLine.length;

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
      openFence = { marker: fence.marker, len: fence.len, baseCol };
      codeBuf = line;
      continue;
    }

    let curCol = col;
    let curIdx = index;
    let curBase = baseCol;
    let startedList = false;
    while (curCol - curBase <= 3) {
      const item = parseListMarker(rawLine, curCol, curIdx);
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
        openFence = { marker: itemFence.marker, len: itemFence.len, baseCol: curBase };
        codeBuf = line;
        continue;
      }
    }

    proseBuf += line;
    prevBlankOrCode = false;
  }
  if (openFence || inIndentedCode) flushCode();
  flushProse();

  const out: Segment[] = [];
  for (const blk of blocks) {
    if (blk.type === "code") {
      out.push(blk);
      continue;
    }
    const s = blk.value;
    let i = 0;
    let segStart = 0;
    while (i < s.length) {
      if (s[i] === "`" && !isEscaped(s, i)) {
        let tickEnd = i;
        while (tickEnd < s.length && s[tickEnd] === "`") tickEnd++;
        const tickLen = tickEnd - i;
        const delim = "`".repeat(tickLen);
        let search = tickEnd;
        let closeIdx = -1;
        while (search < s.length) {
          const found = s.indexOf(delim, search);
          if (found === -1) break;
          const beforeOk = found === 0 || s[found - 1] !== "`";
          const afterOk = found + tickLen >= s.length || s[found + tickLen] !== "`";
          if (beforeOk && afterOk) {
            closeIdx = found;
            break;
          }
          search = found + 1;
        }
        if (closeIdx !== -1) {
          if (i > segStart) out.push({ type: "prose", value: s.slice(segStart, i) });
          out.push({ type: "code", value: s.slice(i, closeIdx + tickLen) });
          i = closeIdx + tickLen;
          segStart = i;
          continue;
        }
        i = tickEnd;
        continue;
      }
      i++;
    }
    if (segStart < s.length) out.push({ type: "prose", value: s.slice(segStart) });
  }
  return out;
}

function readGroupOrToken(src: string, pos: number): { content: string; next: number } {
  let i = pos;
  while (i < src.length && (src[i] === " " || src[i] === "\t" || src[i] === "\n")) i++;
  if (i >= src.length) return { content: "", next: i };
  if (src[i] === "{") {
    let depth = 1;
    let j = i + 1;
    while (j < src.length && depth > 0) {
      if (src[j] === "\\" && j + 1 < src.length) {
        j += 2;
        continue;
      }
      if (src[j] === "{") depth++;
      else if (src[j] === "}") depth--;
      j++;
    }
    return { content: src.slice(i + 1, Math.max(i + 1, j - 1)), next: j };
  }
  if (src[i] === "\\") {
    let j = i + 1;
    if (j < src.length && /[A-Za-z]/.test(src[j]!)) {
      while (j < src.length && /[A-Za-z]/.test(src[j]!)) j++;
      if (src[j] === "*") j++;
    } else if (j < src.length) {
      j++;
    }
    return { content: src.slice(i, j), next: j };
  }
  return { content: src[i]!, next: i + 1 };
}

function tryConvertScript(str: string, map: Record<string, string>): string | null {
  const trimmed = str.trim();
  if (!trimmed) return null;
  let out = "";
  for (const ch of trimmed) {
    if (ch === " ") continue;
    const mapped = map[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out;
}

function formatScript(kind: "^" | "_", rawVal: string): string {
  const val = rawVal.trim();
  if (!val) return "";
  if (kind === "^") {
    if (val === "*" || val === "∗") return "∗";
    if (val === "⋆") return "⋆";
    if (val === "⊤" || val === "ᵀ") return "ᵀ";
    if (val === "′" || val === "'") return "′";
    const uni = tryConvertScript(val, SUP_MAP);
    if (uni) return uni;
    return val.length === 1 ? `^${val}` : `^(${val})`;
  }
  if (val === "⋆") return "⋆";
  if (val === "*" || val === "∗") return "∗";
  const uni = tryConvertScript(val, SUB_MAP);
  if (uni) return uni;
  // Avoid ASCII `_` around multi-char subscripts so native Markdown does not treat them as italics.
  return val.length === 1 && /^[A-Za-z0-9α-ωΑ-Ω]$/.test(val) ? `_${val}` : `₍${val}₎`;
}

function isSimpleFractionPart(s: string): boolean {
  const t = s.trim();
  return !t || (!/[+\-−=<>≤≥/\s]/.test(t) && t.length <= 12);
}

function applyCombiningAccent(rendered: string, combining: string): string {
  const chars = Array.from(rendered.trim());
  if (chars.length === 0) return "";
  return chars[0]! + combining + chars.slice(1).join("");
}

function findMatchingEnd(src: string, envName: string, startPos: number): number {
  const openToken = `\\begin{${envName}}`;
  const closeToken = `\\end{${envName}}`;
  let depth = 1;
  let i = startPos;
  while (i < src.length) {
    const nextOpen = src.indexOf(openToken, i);
    const nextClose = src.indexOf(closeToken, i);
    if (nextClose === -1) return -1;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth++;
      i = nextOpen + openToken.length;
    } else {
      depth--;
      if (depth === 0) return nextClose;
      i = nextClose + closeToken.length;
    }
  }
  return -1;
}

function cleanMathSpacing(str: string): string {
  return str
    .split("\n")
    .map((line) => {
      let l = line.trim();
      if (!l) return "";
      l = l.replace(/[ \t]{3,}/g, "  ");
      l = l.replace(/\s*([=<>≠≤≥≈≡⪰⪯≻≺∈∉⊂⊃⊆⊇→⟶⇒⟹↔⇔↦])\s*/g, " $1 ");
      l = l.replace(/([^\s([{⟨,+−\-=<>≠≤≥≈≡⪰⪯≻≺∈∉→⟶⇒⟹])\s*\+\s*/g, "$1 + ");
      l = l.replace(/([^\s([{⟨,+−\-=<>≠≤≥≈≡⪰⪯≻≺∈∉→⟶⇒⟹])\s*-\s*/g, "$1 − ");
      l = l.replace(/([([{⟨])\s+/g, "$1");
      l = l.replace(/\s+([)\]}⟩.,;:!?])/g, "$1");
      l = l.replace(/,([^\s)\]}⟩])/g, ", $1");
      l = l.replace(/ {2,}([=<>≠≤≥≈≡⪰⪯≻≺∈∉→⟶⇒⟹+−])/g, " $1");
      l = l.replace(/([=<>≠≤≥≈≡⪰⪯≻≺∈∉→⟶⇒⟹+−]) {2,}/g, "$1 ");
      l = l.replace(/\b(min|max|inf|sup|lim)([₀-₉ₐ-ₓ₍₎]+)(?=[A-Za-zα-ωΑ-Ωℰ𝒞ℝℕℤ])/gu, "$1$2 ");
      l = l.replace(
        /\b(min|max|inf|sup|lim|log|ln|exp|sin|cos|tan|det|dim|ker|diag|rank|tr|Tr)(?=[A-Za-zα-ωΑ-Ωℰ𝒞ℝℕℤ])/gu,
        "$1 ",
      );
      return l.trim();
    })
    .filter(Boolean)
    .join("\n");
}

function convertCasesEnv(body: string, depth: number): string {
  const rows = body
    .split(/\\\\(?:\[[^\]]*\])?/)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) =>
      r
        .split("&")
        .map((c) => texToUnicode(c, depth + 1).trim())
        .filter(Boolean)
        .join("  "),
    );
  if (rows.length === 0) return "";
  if (rows.length === 1) return `{ ${rows[0]}`;
  return rows
    .map((row, idx) => `${idx === 0 ? "⎧" : idx === rows.length - 1 ? "⎩" : "⎨"} ${row}`)
    .join("\n");
}

function convertAlignedEnv(body: string, depth: number): string {
  return body
    .split(/\\\\(?:\[[^\]]*\])?/)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) =>
      cleanMathSpacing(
        r
          .split("&")
          .map((c) => texToUnicode(c, depth + 1).trim())
          .filter(Boolean)
          .join(" "),
      ),
    )
    .join("\n");
}

function convertMatrixEnv(body: string, envName: string, depth: number): string {
  const [lDelim, rDelim] =
    envName === "pmatrix"
      ? ["(", ")"]
      : envName === "Bmatrix"
        ? ["{", "}"]
        : envName === "vmatrix"
          ? ["∣", "∣"]
          : envName === "Vmatrix"
            ? ["‖", "‖"]
            : ["[", "]"];
  const rows = body
    .split(/\\\\(?:\[[^\]]*\])?/)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) =>
      r
        .split("&")
        .map((c) => texToUnicode(c, depth + 1).trim())
        .join(", "),
    );
  return rows.length <= 1
    ? `${lDelim}${rows[0] ?? ""}${rDelim}`
    : `${lDelim}${rows.join(" ; ")}${rDelim}`;
}

function texToUnicode(tex: string, depth = 0): string {
  if (depth >= MAX_RECURSION_DEPTH) {
    return tex.replace(/\*/g, "∗").replace(/\|/g, "∣");
  }
  const src = tex.replace(/\r\n?/g, "\n");
  let out = "";
  let i = 0;

  while (i < src.length) {
    const ch = src[i]!;

    if (ch === " " || ch === "\t" || ch === "\n") {
      if (out.length > 0 && !out.endsWith(" ") && !out.endsWith("\n")) out += " ";
      while (i < src.length && (src[i] === " " || src[i] === "\t" || src[i] === "\n")) i++;
      continue;
    }

    if (ch === "{") {
      const grp = readGroupOrToken(src, i);
      out += texToUnicode(grp.content, depth + 1);
      i = grp.next;
      continue;
    }
    if (ch === "}") {
      i++;
      continue;
    }

    if (ch === "^" || ch === "_") {
      const arg = readGroupOrToken(src, i + 1);
      const renderedArg = texToUnicode(arg.content, depth + 1);
      out = out.replace(/[ \t]+$/, "") + formatScript(ch, renderedArg);
      i = arg.next;
      continue;
    }

    if (ch === "\\") {
      const next = src[i + 1];
      if (next === undefined) {
        i++;
        continue;
      }
      if (next === "\\") {
        i += 2;
        const opt = src.slice(i).match(/^\[[^\]]*\]/);
        if (opt) i += opt[0].length;
        out = `${out.replace(/[ \t]+$/, "")}\n`;
        continue;
      }
      if (next === "|") {
        out += "‖";
        i += 2;
        continue;
      }
      if (next === "," || next === ";" || next === ":" || next === " ") {
        if (out.length > 0 && !out.endsWith(" ")) out += " ";
        i += 2;
        continue;
      }
      if (next === "!") {
        i += 2;
        continue;
      }
      if ("{}%&$#_".includes(next) || !/[A-Za-z]/.test(next)) {
        out += next;
        i += 2;
        continue;
      }

      let j = i + 1;
      while (j < src.length && /[A-Za-z]/.test(src[j]!)) j++;
      if (src[j] === "*") j++;
      const cmd = src.slice(i + 1, j);
      i = j;

      if (cmd === "begin") {
        const envArg = readGroupOrToken(src, i);
        const envName = envArg.content.trim();
        const closePos = findMatchingEnd(src, envName, envArg.next);
        if (closePos !== -1) {
          const body = src.slice(envArg.next, closePos);
          i = closePos + `\\end{${envName}}`.length;
          if (envName === "cases" || envName === "dcases") {
            const rendered = convertCasesEnv(body, depth);
            out = out.replace(/[ \t]+$/, "");
            out += (out && !out.endsWith("\n") ? "\n" : "") + rendered;
          } else if (
            /^(aligned|align\*?|gather\*?|gathered|split|eqnarray\*?|multline\*?|array)$/.test(
              envName,
            )
          ) {
            const cleanBody = envName === "array" ? body.replace(/^\s*\{[^}]*\}/, "") : body;
            out += convertAlignedEnv(cleanBody, depth);
          } else if (/^[pbBvV]?matrix$/.test(envName)) {
            out += convertMatrixEnv(body, envName, depth);
          } else {
            out += texToUnicode(body, depth + 1);
          }
          continue;
        }
      }

      if (cmd === "not") {
        const target = readGroupOrToken(src, i);
        i = target.next;
        const tc = target.content.trim();
        out += NEGATED_MAP[tc] ?? `¬${texToUnicode(tc, depth + 1)}`;
        continue;
      }

      if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac" || cmd === "cfrac") {
        const numArg = readGroupOrToken(src, i);
        const denArg = readGroupOrToken(src, numArg.next);
        i = denArg.next;
        const num = cleanMathSpacing(texToUnicode(numArg.content, depth + 1));
        const den = cleanMathSpacing(texToUnicode(denArg.content, depth + 1));
        const numStr = isSimpleFractionPart(num) ? num : `(${num})`;
        const denStr = isSimpleFractionPart(den) ? den : `(${den})`;
        const afterFrac = src.slice(i);
        const followedByOperand = /^\s*[A-Za-z\\(‖⟨]/.test(afterFrac);
        const followedByControl =
          /^\s*\\(?:right|bigr|Bigr|biggr|Biggr|quad|qquad|leq|le|geq|ge|in|notin|to|rightarrow|longrightarrow|Rightarrow|Longrightarrow|iff|implies|end)\b/.test(
            afterFrac,
          );
        const fracStr = `${numStr}/${denStr}`;
        out += followedByOperand && !followedByControl ? `(${fracStr})` : fracStr;
        continue;
      }

      if (cmd === "sqrt") {
        let rootIdx = "";
        let k = i;
        while (k < src.length && src[k] === " ") k++;
        if (src[k] === "[") {
          const closeB = src.indexOf("]", k + 1);
          if (closeB !== -1) {
            rootIdx = texToUnicode(src.slice(k + 1, closeB), depth + 1);
            i = closeB + 1;
          }
        }
        const arg = readGroupOrToken(src, i);
        i = arg.next;
        const inner = cleanMathSpacing(texToUnicode(arg.content, depth + 1));
        const prefix =
          rootIdx === "3"
            ? "∛"
            : rootIdx === "4"
              ? "∜"
              : rootIdx
                ? `${formatScript("^", rootIdx)}√`
                : "√";
        out +=
          inner.length <= 2 && !/[+\-−\s]/.test(inner)
            ? `${prefix}${inner}`
            : `${prefix}(${inner})`;
        continue;
      }

      if (cmd === "underbrace" || cmd === "overbrace") {
        const mainArg = readGroupOrToken(src, i);
        i = mainArg.next;
        const mainText = cleanMathSpacing(texToUnicode(mainArg.content, depth + 1));
        let noteText = "";
        let k = i;
        while (k < src.length && (src[k] === " " || src[k] === "\t" || src[k] === "\n")) k++;
        if ((cmd === "underbrace" && src[k] === "_") || (cmd === "overbrace" && src[k] === "^")) {
          const noteArg = readGroupOrToken(src, k + 1);
          noteText = cleanMathSpacing(texToUnicode(noteArg.content, depth + 1));
          i = noteArg.next;
        }
        out += noteText ? `[${mainText}] (${noteText})` : mainText;
        continue;
      }

      if (cmd === "mathbb" || cmd === "mathcal") {
        const arg = readGroupOrToken(src, i);
        i = arg.next;
        const map = cmd === "mathbb" ? BLACKBOARD_MAP : CALLIGRAPHIC_MAP;
        out += Array.from(arg.content.trim())
          .map((c) => map[c] ?? c)
          .join("");
        continue;
      }

      const combining = COMBINING_ACCENTS[cmd];
      if (combining) {
        const arg = readGroupOrToken(src, i);
        i = arg.next;
        out += applyCombiningAccent(texToUnicode(arg.content, depth + 1), combining);
        continue;
      }

      if (TEXT_WRAPPERS.has(cmd)) {
        const arg = readGroupOrToken(src, i);
        i = arg.next;
        if (cmd === "phantom") continue;
        out += LITERAL_TEXT_WRAPPERS.has(cmd)
          ? arg.content.replace(/\s+/g, " ")
          : texToUnicode(arg.content, depth + 1);
        continue;
      }

      if (SKIP_ARG_COMMANDS.has(cmd)) {
        i = readGroupOrToken(src, i).next;
        continue;
      }

      if (cmd === "textcolor") {
        const cArg = readGroupOrToken(src, i);
        const tArg = readGroupOrToken(src, cArg.next);
        i = tArg.next;
        out += texToUnicode(tArg.content, depth + 1);
        continue;
      }

      const baseCmd = cmd.endsWith("*") ? cmd.slice(0, -1) : cmd;
      const sym = SYMBOL_MAP[cmd] ?? SYMBOL_MAP[baseCmd];
      if (sym !== undefined) {
        if (sym) {
          const needsSpace = /^[A-Za-z]/.test(sym) && /[A-Za-z0-9]$/.test(out);
          out += (needsSpace ? " " : "") + sym;
        }
        continue;
      }

      out += cmd;
      continue;
    }

    if (ch === "*") {
      // Avoid ASCII '*' in native Markdown so multiplication never opens emphasis.
      out += "∗";
      i++;
      continue;
    }
    if (ch === "|") {
      out += "∣";
      i++;
      continue;
    }
    if (ch === "~" || ch === "&") {
      out += " ";
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function hasBracketMathSignal(body: string): boolean {
  return /\\[A-Za-z]{2,}|[\^_]\S|[=<>+*≤≥≠≈±×÷∑∫∞α-ωΑ-Ω]/.test(body);
}

function renderDisplayBlock(tex: string, quotePrefix: string): string {
  const raw = tex.replace(/\r\n?/g, "\n").trim();
  if (!raw || raw.length > MAX_EQUATION_LENGTH) return "";
  const stripped = quotePrefix
    ? raw
        .split("\n")
        .map((line) => line.replace(/^[ \t]*(?:>[ \t]?)+/, ""))
        .join("\n")
    : raw;
  const converted = cleanMathSpacing(texToUnicode(stripped));
  if (!converted) return "";
  const prefix = quotePrefix ? `${quotePrefix}> ` : "> ";
  const quoted = converted
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
  return quotePrefix ? `\n${quoted}\n${quotePrefix}` : `\n\n${quoted}\n\n`;
}

function renderInlineTex(tex: string): string {
  const raw = tex.replace(/\r\n?/g, " ").trim();
  if (!raw || raw.length > MAX_EQUATION_LENGTH) return "";
  return cleanMathSpacing(texToUnicode(raw)).replace(/\n+/g, " ");
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function transformProse(prose: string): string {
  let s = prose.replace(/\r\n?/g, "\n");

  // 1. Display \[ ... \] (preserves Markdown escaped brackets such as `\[1\]` and `- \[ \]`)
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\\" && s[i + 1] === "[" && !isEscaped(s, i)) {
      let j = i + 2;
      let closeIdx = -1;
      while (j < s.length - 1) {
        if (s[j] === "\\" && s[j + 1] === "]" && !isEscaped(s, j)) {
          closeIdx = j;
          break;
        }
        if (s[j] === "\\" && s[j + 1] === "[" && !isEscaped(s, j)) break;
        j++;
      }
      if (closeIdx !== -1) {
        const body = s.slice(i + 2, closeIdx);
        const lineStart = out.lastIndexOf("\n") + 1;
        const beforeOnLine = out.slice(lineStart);
        const qMatch = beforeOnLine.match(/^([ \t]*(?:>[ \t]?)+)[ \t]*$/);
        const atLineStart = Boolean(qMatch) || /^[ \t]*$/.test(beforeOnLine);
        const afterChar = s[closeIdx + 2];
        const hasSignal = hasBracketMathSignal(body);
        const restOfLine = s.slice(closeIdx + 2).match(/^[^\n]*/)?.[0] ?? "";
        const endsLineCleanly = /^[ \t]*(?:[.,;:!?。，；：！？][ \t]*)?$/.test(restOfLine);
        const isLinkBracket = afterChar === "]";
        const valid =
          body.trim().length > 0 &&
          body.length <= MAX_EQUATION_LENGTH &&
          !isLinkBracket &&
          !isWordChar(afterChar) &&
          (atLineStart ? endsLineCleanly || hasSignal : hasSignal);

        if (valid) {
          const rendered = renderDisplayBlock(body, qMatch?.[1] ?? "");
          if (rendered) {
            if (atLineStart) out = out.slice(0, lineStart);
            else out = out.replace(/[ \t]+$/, "");
            out += rendered;
            i = closeIdx + 2;
            while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
            continue;
          }
        }
      }
    }
    out += s[i]!;
    i++;
  }
  s = out;

  // 2. Display $$ ... $$ (skips price tiers like `($$) or ($$)` and `$$ or $$`)
  out = "";
  i = 0;
  while (i < s.length) {
    if (s[i] === "$" && s[i + 1] === "$" && !isEscaped(s, i)) {
      const prev = i > 0 ? s[i - 1] : undefined;
      const first = s[i + 2];
      const tightSingleLine =
        first !== undefined &&
        first !== "\n" &&
        first !== " " &&
        first !== "\t" &&
        first !== "$" &&
        first !== ")" &&
        first !== "]" &&
        first !== "}";
      const lineStart = out.lastIndexOf("\n") + 1;
      const beforeOnLine = out.slice(lineStart);
      const qMatch = beforeOnLine.match(/^([ \t]*(?:>[ \t]?)+)[ \t]*$/);
      const atLineStart = Boolean(qMatch) || /^[ \t]*$/.test(beforeOnLine);
      const isFenceStart = atLineStart && (first === "\n" || first === "\r" || first === " ");

      if (prev !== "$" && !/\d/.test(prev ?? "") && (tightSingleLine || isFenceStart)) {
        let j = i + 2;
        let closeIdx = -1;
        while (j < s.length - 1) {
          if (s[j] === "$" && s[j + 1] === "$" && !isEscaped(s, j)) {
            closeIdx = j;
            break;
          }
          j++;
        }
        if (closeIdx !== -1) {
          const body = s.slice(i + 2, closeIdx);
          const last = body[body.length - 1];
          const after = s[closeIdx + 2];
          const validSingleLine =
            tightSingleLine &&
            !body.includes("\n") &&
            last !== " " &&
            last !== "\t" &&
            after !== "$" &&
            !isWordChar(after);
          const validFence =
            isFenceStart &&
            body.includes("\n") &&
            /^\s*$/.test(s.slice(closeIdx + 2).match(/^[^\n]*/)?.[0] ?? "");

          if ((validSingleLine || validFence) && body.trim().length > 0) {
            const rendered = renderDisplayBlock(body, qMatch?.[1] ?? "");
            if (rendered) {
              if (atLineStart) out = out.slice(0, lineStart);
              else out = out.replace(/[ \t]+$/, "");
              out += rendered;
              i = closeIdx + 2;
              while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
              continue;
            }
          }
        }
      }
    }
    out += s[i]!;
    i++;
  }
  s = out;

  // 3. Inline \( ... \)
  out = "";
  i = 0;
  while (i < s.length) {
    if (s[i] === "\\" && s[i + 1] === "(" && !isEscaped(s, i)) {
      let j = i + 2;
      let closeIdx = -1;
      while (j < s.length - 1) {
        if (s[j] === "\\" && s[j + 1] === ")" && !isEscaped(s, j)) {
          closeIdx = j;
          break;
        }
        if (s[j] === "\n" && s[j + 1] === "\n") break;
        j++;
      }
      if (closeIdx !== -1) {
        const rendered = renderInlineTex(s.slice(i + 2, closeIdx));
        if (rendered) {
          out += rendered;
          i = closeIdx + 2;
          continue;
        }
      }
    }
    out += s[i]!;
    i++;
  }
  s = out;

  // 4. Inline $...$ (tight delimiters matching web `markdown-math.ts` to keep prices & $HOME literal)
  out = "";
  i = 0;
  while (i < s.length) {
    if (s[i] === "$" && !isEscaped(s, i) && s[i + 1] !== "$") {
      const prev = i > 0 ? s[i - 1] : undefined;
      const first = s[i + 1];
      if (
        prev !== "$" &&
        !/\d/.test(prev ?? "") &&
        first !== undefined &&
        first !== " " &&
        first !== "\t" &&
        first !== "\n" &&
        first !== "$"
      ) {
        let j = i + 1;
        let closeIdx = -1;
        while (j < s.length) {
          if (s[j] === "\n") break;
          if (s[j] === "\\" && j + 1 < s.length) {
            j += 2;
            continue;
          }
          if (s[j] === "$") {
            closeIdx = j;
            break;
          }
          j++;
        }
        if (closeIdx !== -1) {
          const body = s.slice(i + 1, closeIdx);
          const last = body[body.length - 1];
          const after = s[closeIdx + 1];
          if (
            body.length > 0 &&
            last !== " " &&
            last !== "\t" &&
            after !== "$" &&
            !isWordChar(after)
          ) {
            const rendered = renderInlineTex(body);
            if (rendered) {
              out += rendered;
              i = closeIdx + 1;
              continue;
            }
          }
        }
      }
    }
    out += s[i]!;
    i++;
  }

  return out.replace(/\n{3,}/g, "\n\n");
}

/** Formats LaTeX math expressions in Markdown as readable Unicode while keeping code and prose intact. */
export function formatNativeMathMarkdown(markdown: string): string {
  if (
    !markdown ||
    (!markdown.includes("$") && !markdown.includes("\\(") && !markdown.includes("\\["))
  ) {
    return markdown;
  }
  const segments = splitCodeAndProse(markdown);
  let changed = false;
  const result = segments.map((seg) => {
    if (seg.type !== "prose") return seg.value;
    const next = transformProse(seg.value);
    if (next !== seg.value) changed = true;
    return next;
  });
  return changed ? result.join("") : markdown;
}
