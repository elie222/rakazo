// Lightweight LaTeX-to-Unicode renderer for native mobile Markdown views (no WebView or font bundle).

import {
  isEscaped,
  matchLineQuotePrefix,
  splitCodeAndProseDetailed,
  stripQuotePrefixes,
} from "./native-math-segments";
import { cleanMathSpacing, texToUnicode, trimEndInlineSpaces } from "./native-math-unicode";

const MAX_EQUATION_LENGTH = 4096;
const MAX_DOCUMENT_LENGTH = 120_000;
const MIN_INCREMENTAL_PREFIX_LENGTH = 256;

function hasBracketMathSignal(body: string): boolean {
  return /\\[A-Za-z]{2,}|[\^_]\S|[=<>+*≤≥≠≈±×÷∑∫∞α-ωΑ-Ω]/.test(body);
}

function renderDisplayBlock(tex: string, quotePrefix: string): string {
  const raw = tex.replace(/\r\n?/g, "\n").trim();
  if (!raw || raw.length > MAX_EQUATION_LENGTH) return "";
  const stripped = quotePrefix
    ? raw
        .split("\n")
        .map((line) => line.slice(stripQuotePrefixes(line).index))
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

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isWordChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isCleanLineRest(s: string, pos: number, allowPunct: boolean): boolean {
  let k = pos;
  while (k < s.length && (s[k] === " " || s[k] === "\t")) k++;
  if (allowPunct && k < s.length && ".,;:!?。，；：！？".includes(s[k]!)) {
    k++;
    while (k < s.length && (s[k] === " " || s[k] === "\t")) k++;
  }
  return k === s.length || s[k] === "\n";
}

function hasMathDelimiter(text: string): boolean {
  return text.includes("$") || text.includes("\\(") || text.includes("\\[");
}

// Tracks the current output line linearly without backward scans so long single-line inputs stay O(n).
function createLineTracker(source: string) {
  let out = "";
  let copied = 0;
  let changed = false;
  let lineStart = 0;
  let linePrefixInvalid = false;
  let nextNl = source.indexOf("\n");

  const appendTo = (end: number) => {
    if (end <= copied) return;
    if (nextNl !== -1 && nextNl < end) {
      let lastNl = nextNl;
      while (true) {
        const candidate = source.indexOf("\n", lastNl + 1);
        if (candidate === -1 || candidate >= end) {
          nextNl = candidate;
          break;
        }
        lastNl = candidate;
      }
      if (lastNl >= copied) {
        lineStart = out.length + (lastNl - copied) + 1;
        linePrefixInvalid = false;
      }
    }
    out += source.slice(copied, end);
    copied = end;
  };

  return {
    inspectLinePrefix(openIdx: number): { atLineStart: boolean; quotePrefix: string } {
      appendTo(openIdx);
      if (linePrefixInvalid) return { atLineStart: false, quotePrefix: "" };
      const matched = matchLineQuotePrefix(out, lineStart, out.length);
      if (!matched.atLineStart) linePrefixInvalid = true;
      return matched;
    },
    emitDisplay(rendered: string, atLineStart: boolean, nextIndex: number) {
      if (atLineStart) out = out.slice(0, lineStart);
      else out = trimEndInlineSpaces(out);
      const rNl = rendered.lastIndexOf("\n");
      if (rNl !== -1) {
        lineStart = out.length + rNl + 1;
        linePrefixInvalid = false;
      }
      out += rendered;
      changed = true;
      copied = nextIndex;
      if (nextNl !== -1 && nextNl < copied) nextNl = source.indexOf("\n", copied);
    },
    finish(): string {
      return changed ? out + source.slice(copied) : source;
    },
  };
}

function transformProse(prose: string): string {
  let s = prose.includes("\r") ? prose.replace(/\r\n?/g, "\n") : prose;

  // 1. Display \[ ... \] (preserves Markdown escaped brackets such as `\[1\]` and `- \[ \]`)
  if (s.includes("\\[") && s.includes("\\]")) {
    const tracker = createLineTracker(s);
    let i = 0;
    let cachedClose = -2;
    let cachedNextOpen = -2;

    while (i < s.length) {
      const openIdx = s.indexOf("\\[", i);
      if (openIdx === -1) break;
      if (isEscaped(s, openIdx)) {
        i = openIdx + 2;
        continue;
      }
      const limit = Math.min(s.length - 1, openIdx + 2 + MAX_EQUATION_LENGTH);
      let closeIdx = -1;
      let search = openIdx + 2;
      let noMoreClose = false;
      while (search < limit) {
        if (cachedClose !== -1 && cachedClose < search) cachedClose = s.indexOf("\\]", search);
        if (cachedClose === -1) {
          noMoreClose = true;
          break;
        }
        if (cachedClose >= limit) break;
        if (cachedNextOpen !== -1 && cachedNextOpen < search) {
          cachedNextOpen = s.indexOf("\\[", search);
        }
        if (cachedNextOpen !== -1 && cachedNextOpen < cachedClose) {
          if (!isEscaped(s, cachedNextOpen)) break;
          search = cachedNextOpen + 2;
          continue;
        }
        if (!isEscaped(s, cachedClose)) {
          closeIdx = cachedClose;
          break;
        }
        search = cachedClose + 2;
      }
      if (noMoreClose) break;
      if (closeIdx !== -1) {
        const body = s.slice(openIdx + 2, closeIdx);
        const afterChar = s[closeIdx + 2];
        if (
          body.trim().length > 0 &&
          body.length <= MAX_EQUATION_LENGTH &&
          afterChar !== "]" &&
          !isWordChar(afterChar)
        ) {
          const { atLineStart, quotePrefix } = tracker.inspectLinePrefix(openIdx);
          const hasSignal = hasBracketMathSignal(body);
          const endsLineCleanly = isCleanLineRest(s, closeIdx + 2, true);
          if (atLineStart ? endsLineCleanly || hasSignal : hasSignal) {
            const rendered = renderDisplayBlock(body, quotePrefix);
            if (rendered) {
              i = closeIdx + 2;
              while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
              tracker.emitDisplay(rendered, atLineStart, i);
              continue;
            }
          }
        }
      }
      i = openIdx + 2;
    }
    s = tracker.finish();
  }

  // 2. Display $$ ... $$ (skips price tiers like `($$) or ($$)` and `$$ or $$`)
  if (s.includes("$$")) {
    const tracker = createLineTracker(s);
    let i = 0;
    let cachedClose = -2;

    while (i < s.length) {
      const openIdx = s.indexOf("$$", i);
      if (openIdx === -1) break;
      if (isEscaped(s, openIdx)) {
        i = openIdx + 1;
        continue;
      }
      const prev = openIdx > 0 ? s[openIdx - 1] : undefined;
      const first = s[openIdx + 2];
      if (prev === "$" || isDigit(prev)) {
        i = openIdx + 1;
        continue;
      }
      const tightSingleLine =
        first !== undefined &&
        first !== "\n" &&
        first !== " " &&
        first !== "\t" &&
        first !== "$" &&
        first !== ")" &&
        first !== "]" &&
        first !== "}";
      const maybeFenceStart = first === "\n" || first === "\r" || first === " ";
      if (!tightSingleLine && !maybeFenceStart) {
        i = openIdx + 1;
        continue;
      }

      const { atLineStart, quotePrefix } = tracker.inspectLinePrefix(openIdx);
      const isFenceStart = atLineStart && maybeFenceStart;
      if (!tightSingleLine && !isFenceStart) {
        i = openIdx + 1;
        continue;
      }

      const limit = Math.min(s.length - 1, openIdx + 2 + MAX_EQUATION_LENGTH);
      let closeIdx = -1;
      let search = openIdx + 2;
      let noMoreClose = false;
      while (search < limit) {
        if (cachedClose !== -1 && cachedClose < search) cachedClose = s.indexOf("$$", search);
        if (cachedClose === -1) {
          noMoreClose = true;
          break;
        }
        if (cachedClose >= limit) break;
        if (!isEscaped(s, cachedClose)) {
          closeIdx = cachedClose;
          break;
        }
        search = cachedClose + 1;
      }
      if (noMoreClose) break;
      if (closeIdx !== -1) {
        const body = s.slice(openIdx + 2, closeIdx);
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
          isFenceStart && body.includes("\n") && isCleanLineRest(s, closeIdx + 2, false);

        if ((validSingleLine || validFence) && body.trim().length > 0) {
          const rendered = renderDisplayBlock(body, quotePrefix);
          if (rendered) {
            i = closeIdx + 2;
            while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
            tracker.emitDisplay(rendered, atLineStart, i);
            continue;
          }
        }
      }
      i = openIdx + 1;
    }
    s = tracker.finish();
  }

  // 3. Inline \( ... \)
  if (s.includes("\\(") && s.includes("\\)")) {
    let out = "";
    let copied = 0;
    let changed = false;
    let i = 0;
    let cachedClose = -2;
    let cachedNextOpen = -2;
    let cachedBlank = -2;

    while (i < s.length) {
      const openIdx = s.indexOf("\\(", i);
      if (openIdx === -1) break;
      if (isEscaped(s, openIdx)) {
        i = openIdx + 2;
        continue;
      }
      const limit = Math.min(s.length - 1, openIdx + 2 + MAX_EQUATION_LENGTH);
      if (cachedBlank !== -1 && cachedBlank < openIdx + 2) {
        cachedBlank = s.indexOf("\n\n", openIdx + 2);
      }
      const effectiveLimit = cachedBlank !== -1 && cachedBlank < limit ? cachedBlank : limit;
      let closeIdx = -1;
      let search = openIdx + 2;
      let noMoreClose = false;
      while (search < effectiveLimit) {
        if (cachedClose !== -1 && cachedClose < search) cachedClose = s.indexOf("\\)", search);
        if (cachedClose === -1) {
          noMoreClose = true;
          break;
        }
        if (cachedClose >= effectiveLimit) break;
        if (cachedNextOpen !== -1 && cachedNextOpen < search) {
          cachedNextOpen = s.indexOf("\\(", search);
        }
        if (cachedNextOpen !== -1 && cachedNextOpen < cachedClose) {
          if (!isEscaped(s, cachedNextOpen)) break;
          search = cachedNextOpen + 2;
          continue;
        }
        if (!isEscaped(s, cachedClose)) {
          closeIdx = cachedClose;
          break;
        }
        search = cachedClose + 2;
      }
      if (noMoreClose) break;
      if (closeIdx !== -1) {
        const rendered = renderInlineTex(s.slice(openIdx + 2, closeIdx));
        if (rendered) {
          out += s.slice(copied, openIdx) + rendered;
          changed = true;
          i = closeIdx + 2;
          copied = i;
          continue;
        }
      }
      i = openIdx + 2;
    }
    if (changed) s = out + s.slice(copied);
  }

  // 4. Inline $...$ (tight delimiters matching web `markdown-math.ts` to keep prices & $HOME literal)
  if (s.includes("$")) {
    let out = "";
    let copied = 0;
    let changed = false;
    let i = 0;
    let cachedClose = -2;
    let cachedNl = -2;

    while (i < s.length) {
      const openIdx = s.indexOf("$", i);
      if (openIdx === -1) break;
      if (isEscaped(s, openIdx)) {
        i = openIdx + 1;
        continue;
      }
      if (s[openIdx + 1] === "$") {
        let end = openIdx + 2;
        while (end < s.length && s[end] === "$") end++;
        i = end;
        continue;
      }
      const prev = openIdx > 0 ? s[openIdx - 1] : undefined;
      const first = s[openIdx + 1];
      if (
        prev === "$" ||
        isDigit(prev) ||
        first === undefined ||
        first === " " ||
        first === "\t" ||
        first === "\n" ||
        first === "$"
      ) {
        i = openIdx + 1;
        continue;
      }

      const maxEnd = Math.min(s.length, openIdx + 1 + MAX_EQUATION_LENGTH);
      if (cachedNl !== -1 && cachedNl < openIdx + 1) cachedNl = s.indexOf("\n", openIdx + 1);
      const lineLimit = cachedNl !== -1 && cachedNl < maxEnd ? cachedNl : maxEnd;
      let closeIdx = -1;
      let search = openIdx + 1;
      let noMoreDollar = false;
      while (search < lineLimit) {
        if (cachedClose !== -1 && cachedClose < search) cachedClose = s.indexOf("$", search);
        if (cachedClose === -1) {
          noMoreDollar = true;
          break;
        }
        if (cachedClose >= lineLimit) break;
        if (!isEscaped(s, cachedClose)) {
          closeIdx = cachedClose;
          break;
        }
        search = cachedClose + 1;
      }
      if (noMoreDollar) break;
      if (closeIdx !== -1) {
        const body = s.slice(openIdx + 1, closeIdx);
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
            out += s.slice(copied, openIdx) + rendered;
            changed = true;
            i = closeIdx + 1;
            copied = i;
            continue;
          }
        }
      }
      i = openIdx + 1;
    }
    if (changed) s = out + s.slice(copied);
  }

  return s.includes("\n\n\n") ? s.replace(/\n{3,}/g, "\n\n") : s;
}

function formatSegments(markdown: string): string {
  const { segments } = splitCodeAndProseDetailed(markdown);
  let changed = false;
  const result = segments.map((seg) => {
    if (seg.type !== "prose") return seg.value;
    const next = transformProse(seg.value);
    if (next !== seg.value) changed = true;
    return next;
  });
  return changed ? result.join("") : markdown;
}

/** Formats LaTeX math expressions in Markdown as readable Unicode while keeping code and prose intact. */
export function formatNativeMathMarkdown(markdown: string): string {
  if (!markdown || markdown.length > MAX_DOCUMENT_LENGTH || !hasMathDelimiter(markdown)) {
    return markdown;
  }
  return formatSegments(markdown);
}

export type NativeMathStreamState = {
  rawPrefix: string;
  formattedPrefix: string;
  prefixTrailingProseNewlines: number;
  lastRaw: string;
  lastFormatted: string;
};

function countTrailingNewlines(str: string): number {
  let count = 0;
  for (let i = str.length - 1; i >= 0 && str[i] === "\n" && count < 2; i--) count++;
  return count;
}

function countLeadingNewlines(str: string): number {
  let count = 0;
  while (count < str.length && str[count] === "\n") count++;
  return count;
}

function joinFormattedParts(
  prefix: string,
  prefixTrailingProseNewlines: number,
  tail: string,
): string {
  if (!prefix) return tail;
  if (!tail) return prefix;
  const tailLeading = countLeadingNewlines(tail);
  const overlap = prefixTrailingProseNewlines + tailLeading - 2;
  if (overlap > 0 && tailLeading > 0) {
    return prefix + tail.slice(Math.min(overlap, tailLeading));
  }
  return prefix + tail;
}

function tryFreezePrefix(
  tail: string,
): { raw: string; formatted: string; trailingProseNewlines: number } | null {
  if (tail.length < MIN_INCREMENTAL_PREFIX_LENGTH || tail.includes("\r")) return null;
  const sep = tail.lastIndexOf("\n\n");
  if (sep <= 0) return null;
  let cut = sep + 2;
  while (cut < tail.length && tail[cut] === "\n") cut++;
  if (cut >= tail.length) return null;
  const nextCh = tail[cut]!;
  // Only freeze before a top-level non-indented, non-quote, non-fence line.
  if (nextCh === " " || nextCh === "\t" || nextCh === ">" || nextCh === "`" || nextCh === "~") {
    return null;
  }

  const candidate = tail.slice(0, cut);
  const candidateHasMath = hasMathDelimiter(candidate);
  if (!candidateHasMath && candidate.includes("\n\n\n")) return null;

  const { segments, hasOpenFence, hasUnmatchedBacktick } = splitCodeAndProseDetailed(candidate);
  if (hasOpenFence || hasUnmatchedBacktick) return null;
  const lastSeg = segments.at(-1);
  if (lastSeg?.type !== "prose") return null;

  if (!candidateHasMath) {
    return {
      raw: candidate,
      formatted: candidate,
      trailingProseNewlines: countTrailingNewlines(lastSeg.value),
    };
  }

  const formattedParts = segments.map((seg) =>
    seg.type === "prose" ? transformProse(seg.value) : seg.value,
  );
  const lastFormatted = formattedParts.at(-1)!;
  const checkFrom = Math.max(0, lastFormatted.length - MAX_EQUATION_LENGTH * 2);
  if (lastFormatted.includes("\\[", checkFrom) || lastFormatted.includes("$$", checkFrom)) {
    return null;
  }
  return {
    raw: candidate,
    formatted: formattedParts.join(""),
    trailingProseNewlines: countTrailingNewlines(lastFormatted),
  };
}

/**
 * Incrementally formats streamed Markdown by reusing already-completed top-level paragraphs,
 * avoiding full-document re-parsing on every streamed chunk.
 */
export function formatNativeMathStreaming(
  markdown: string,
  previous: NativeMathStreamState | undefined,
): NativeMathStreamState {
  if (previous && markdown === previous.lastRaw) return previous;
  if (!markdown || markdown.length > MAX_DOCUMENT_LENGTH || !hasMathDelimiter(markdown)) {
    return {
      rawPrefix: "",
      formattedPrefix: "",
      prefixTrailingProseNewlines: 0,
      lastRaw: markdown,
      lastFormatted: markdown,
    };
  }

  let rawPrefix = "";
  let formattedPrefix = "";
  let prefixTrailingProseNewlines = 0;
  if (previous && previous.rawPrefix.length > 0 && markdown.startsWith(previous.rawPrefix)) {
    rawPrefix = previous.rawPrefix;
    formattedPrefix = previous.formattedPrefix;
    prefixTrailingProseNewlines = previous.prefixTrailingProseNewlines;
  }

  let tail = rawPrefix ? markdown.slice(rawPrefix.length) : markdown;
  const frozen = tryFreezePrefix(tail);
  if (frozen) {
    formattedPrefix = joinFormattedParts(
      formattedPrefix,
      prefixTrailingProseNewlines,
      frozen.formatted,
    );
    rawPrefix += frozen.raw;
    prefixTrailingProseNewlines = frozen.trailingProseNewlines;
    tail = tail.slice(frozen.raw.length);
  }

  const tailFormatted =
    rawPrefix && !hasMathDelimiter(tail) && !tail.includes("\n\n\n") && !tail.includes("\r")
      ? tail
      : formatSegments(tail);
  const lastFormatted = joinFormattedParts(
    formattedPrefix,
    prefixTrailingProseNewlines,
    tailFormatted,
  );

  return {
    rawPrefix,
    formattedPrefix,
    prefixTrailingProseNewlines,
    lastRaw: markdown,
    lastFormatted,
  };
}
