import { decodeHtmlEntities, linkLabel } from "@rakazo/contracts";

const PAYLOAD_MARK = "\uE000";
/**
 * A preview collapses to one line. Cap the source so a huge reply cannot
 * stall formatting — Android walks replies one at a time on its poll loop.
 * Leading whitespace does not spend this budget; a pad must not hide the body.
 */
const MAX_PREVIEW_SOURCE = 4_096;

/**
 * Markdown source → a single plain line for previews and notifications.
 * `maxSource` caps how much source is read; a caller that converts content the
 * user explicitly asked for, one line at a time, can raise it. `onScreen` gives the words a chat
 * draws: tags as typed, web addresses by their label, and no image descriptions.
 */
export function plainTextFromMarkdown(
  markdown: string,
  {
    maxSource = MAX_PREVIEW_SOURCE,
    onScreen = false,
  }: { maxSource?: number; onScreen?: boolean } = {},
): string {
  // Fixed one-char tokens: literal mark characters are stashed first so tokens
  // never collide, and token length stays constant regardless of input — an
  // adversarial reply cannot inflate the intermediate string. Payload count
  // is bounded by the input length, and each payload is a slice of it.
  const payloads: string[] = [PAYLOAD_MARK];
  const markToken = `${PAYLOAD_MARK}0${PAYLOAD_MARK}`;
  const payloadPattern = new RegExp(`${PAYLOAD_MARK}(\\d+)${PAYLOAD_MARK}`, "g");
  // Restored payload text is never rescanned — literal marks that come back
  // out of a payload cannot form phantom tokens. Payloads only ever contain
  // earlier tokens, so the recursion is bounded by the payload count.
  const restore = (text: string): string =>
    text.replace(payloadPattern, (_match, index: string) => restore(payloads[Number(index)] ?? ""));
  // A payload's text must never carry a raw mark: one could sit next to
  // digits and impersonate a token on restore (a payload could even refer to
  // itself and recurse forever). Marks are rewritten as payload-0 tokens.
  const stash = (payload: string): string => {
    payloads.push(payload.replaceAll(PAYLOAD_MARK, markToken));
    return `${PAYLOAD_MARK}${payloads.length - 1}${PAYLOAD_MARK}`;
  };

  const source = boundedPreviewSource(markdown, maxSource);
  let text = source.text.replaceAll(PAYLOAD_MARK, markToken);
  text = takeFencedCode(text, stash, source.truncated);
  // Recognize the closing marker before inline formatting changes the line.
  text = text.replace(
    /(^|\n)( {0,3}#{1,6}(?=[ \t])[^\n]*?)[ \t]#+[ \t]*(?=\n|$)/g,
    (marker, lineStart: string, heading: string, index: number) =>
      source.truncated && index + marker.length === text.length
        ? marker
        : `${lineStart}${heading} `,
  );
  text = takeInlineCode(text, stash);
  text = takeEscapes(text, stash);
  // Autolinks may contain stashed escapes; flatten only those literal payloads.
  const address = (url: string) => {
    const literal = restore(url);
    return stash(onScreen ? linkLabel(literal, literal) : literal);
  };
  text = takeLinks(text, onScreen)
    .replace(/<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s]*)>/g, (_match, url: string) => address(url))
    .replace(/<([^<>\s]+)>/g, (match, email: string) =>
      isEmail(email) ? stash(restore(email)) : match,
    );
  if (onScreen) text = text.replace(BARE_URL, address);
  else text = stripHtmlTags(text);
  text = stripUnderscoreEmphasis(text);
  // Table rows keep only their cells; a separator row is pure syntax.
  // flattenTableRows also strips heading/list/quote/break markers per line so
  // it can see them: a marked line interrupts the table instead of becoming a
  // phantom row, while its stripped text still previews. Runs before the
  // emphasis strips so "| **a** |" still reads "a".
  // Emphasis needs CommonMark flanking: the opener is followed by a non-space
  // and the closer is preceded by one, so `2 * y * 3` and `2 ** 3 ** 4` keep
  // their operators. A preview that is only an empty marker pair stays empty.
  text = flattenTableRows(text, onScreen ? " " : ", ")
    .replace(/^\s*(?:\*\*[ \t]*\*\*|\*[ \t]+\*)\s*$/, "")
    .replace(/.+/g, stripBold)
    .replace(/(\*)(?=\S)([^*\n]*[^*\s])\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1");
  // Entities decode last, outside stashed code, so `&amp;` in code stays literal.
  // A decoded private-use mark becomes a literal-mark payload, never a token.
  text = text.replace(/[^\uE000]+/g, (part) =>
    decodeHtmlEntities(part).replaceAll(PAYLOAD_MARK, markToken),
  );
  return restore(text).replace(/\s+/g, " ").trim();
}

/** A bare web address, without the punctuation that ends a sentence or closes a wrapper after it. */
export const BARE_URL =
  /https?:\/\/[^\s<>|"'`，。、；：！？）】」]*[^\s<>|"'`，。、；：！？）】」.,;:!?*_~)\]]/gi;

/** `name@host.tld`, checked in one pass: a pattern for it backtracks on a long run of `@` and `.`. */
function isEmail(text: string): boolean {
  const at = text.indexOf("@", 1);
  return at > 0 && text.lastIndexOf(".", text.length - 2) > at + 1;
}

/** Drops each `**` pair on a line. An opener without a closer ends the line's search. */
function stripBold(line: string): string {
  const opener = /\*\*(?=\S)/g;
  const closer = /\S\*\*/g;
  let out = "";
  let from = 0;
  for (let open = opener.exec(line); open; open = opener.exec(line)) {
    closer.lastIndex = open.index + 2;
    const close = closer.exec(line);
    if (!close) break;
    out += line.slice(from, open.index) + line.slice(open.index + 2, close.index + 1);
    from = close.index + 3;
    opener.lastIndex = from;
  }
  return out + line.slice(from);
}

const TABLE_ROW = /^\s*\|(.+)\|\s*$/;

/** Every GFM delimiter cell needs at least one hyphen: `| : |` is content. */
function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  return trimmed
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .every((cell) => /^:?-+:?$/.test(cell.trim()));
}

/** Heading, quote, list and break markers; the line's own text survives.
 *  Mirrors Android: headings allow ≤3 leading spaces, `>` needs no space. */
function stripLineMarker(line: string): string {
  const stripped = line
    .replace(/^\s{0,3}#{1,6}\s+/, "")
    .replace(/^\s*>\s?/, "")
    .replace(/^\s*[-*+]\s+(?:\[[ xX]\](?:\s+|$))?/, "")
    .replace(/^\s*\d+[.)]\s+(?:\[[ xX]\](?:\s+|$))?/, "");
  return /^\s*[-*_]{3,}\s*$/.test(stripped) ? "" : stripped;
}

/** Row text → "a, b"; edge pipes only produce empty ends, which drop out. */
function tableCells(line: string, separator: string): string {
  return line
    .split("|")
    .map((cell) => cell.trim())
    .filter(Boolean)
    .join(separator);
}

/**
 * One line per table row ("a, b"). A separator line opens a table only when
 * the line above it held a pipe — that header may omit the outer pipes, and
 * lines after the separator are data rows even without them, until the first
 * no-pipe line ends the table. Only the first separator is syntax; later
 * dash-only rows are data. Pipe-wrapped lines still flatten leniently outside
 * tables so sloppy single rows preview cleanly. Lines carrying a block
 * marker (heading, quote, list, break) can never be table rows — they end the
 * table — but a quoted stand-alone row like `> | a |` still flattens, while a
 * marked separator row stays syntax.
 */
function flattenTableRows(text: string, separator: string): string {
  const out: string[] = [];
  let inTable = false;
  let prevHadPipe = false;
  let prevFlattened = false;
  for (const rawLine of text.split("\n")) {
    const line = stripLineMarker(rawLine);
    if (line !== rawLine) {
      inTable = false;
      prevHadPipe = false;
      prevFlattened = false;
      // A separator row stays syntax even behind a quote or list marker.
      if (!isTableSeparator(line)) {
        out.push(TABLE_ROW.test(line) ? tableCells(line, separator) : line);
      }
      continue;
    }
    if (!line.includes("|")) {
      inTable = false;
      prevHadPipe = false;
      prevFlattened = false;
      out.push(line);
      continue;
    }
    if (inTable) {
      out.push(tableCells(line, separator));
      prevHadPipe = true;
      prevFlattened = true;
      continue;
    }
    if (isTableSeparator(line)) {
      if (prevHadPipe) {
        inTable = true;
        // A header written without outer pipes was emitted raw; flatten it now.
        if (!prevFlattened) out[out.length - 1] = tableCells(out[out.length - 1] ?? "", separator);
      }
      continue;
    }
    if (TABLE_ROW.test(line)) {
      out.push(tableCells(line, separator));
      prevFlattened = true;
    } else {
      out.push(line);
      prevFlattened = false;
    }
    prevHadPipe = true;
  }
  return out.join("\n");
}

/** Pair delimiter runs once, without rescanning unmatched suffixes. */
function stripUnderscoreEmphasis(text: string): string {
  type Delimiter = { start: number; end: number; removed: number };
  const delimiters: Delimiter[] = [];
  const openers: Delimiter[] = [];
  let previousEnd = 0;
  for (const match of text.matchAll(/_+/g)) {
    const start = match.index;
    const end = start + match[0].length;
    if (text.slice(previousEnd, start).includes("\n")) {
      openers.length = 0;
    }
    previousEnd = end;
    const delimiter = { start, end, removed: 0 };
    delimiters.push(delimiter);
    // Two UTF-16 units preserve astral letters when checking each adjacent code point.
    const before = text.slice(Math.max(0, start - 2), start);
    const after = text.slice(end, end + 2);
    const canClose = !/^[\p{L}\p{N}\p{M}]/u.test(after) && /\S$/u.test(before);
    let remaining = end - start;
    while (canClose && remaining > 0 && openers.length) {
      const opener = openers[openers.length - 1];
      if (!opener) break;
      const available = opener.end - opener.start - opener.removed;
      const paired = Math.min(available, remaining);
      opener.removed += paired;
      delimiter.removed += paired;
      remaining -= paired;
      if (paired === available) openers.pop();
    }
    if (remaining > 0 && !/[\p{L}\p{N}\p{M}]$/u.test(before) && /^\S/u.test(after)) {
      openers.push(delimiter);
    }
  }
  const parts: string[] = [];
  let from = 0;
  for (const delimiter of delimiters) {
    if (!delimiter.removed) continue;
    parts.push(text.slice(from, delimiter.start));
    parts.push("_".repeat(delimiter.end - delimiter.start - delimiter.removed));
    from = delimiter.end;
  }
  parts.push(text.slice(from));
  return parts.join("");
}

/** Strip Markdown first so truncation cannot land inside a marker. */
export function truncatedPlainText(markdown: string, maxChars: number): string {
  return truncatePlainText(plainTextFromMarkdown(markdown), maxChars);
}

/** A chat's last message as the first words of one plain line, for a chat list row. */
export function previewSnippet(markdown: string, maxWords = 12): string {
  const words = plainTextFromMarkdown(markdown).split(/\s+/).filter(Boolean);
  return words.slice(0, maxWords).join(" ");
}

/** Keep UTF-16 offsets while avoiding cuts inside a surrogate pair. */
export function textBoundary(text: string, offset: number): number {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
    ? offset - 1
    : offset;
}

/** Return a shorter nonempty prefix length, or zero when none exists. */
export function shortenedTextLength(text: string): number {
  const half = textBoundary(text, Math.floor(text.length / 2));
  // When the first character is a surrogate pair, retain it if there is more text.
  return half || (text.length > 2 ? 2 : 0);
}

/** Shorten plain text without splitting a surrogate pair. */
export function truncatePlainText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, textBoundary(text, maxChars));
}

/**
 * For each position, the `>` that closes a tag whose rest starts there, ignoring `>` inside quoted
 * attributes, or -1. Read once from the end, so many unclosed tags do not each scan the text.
 */
function htmlTagCloses(text: string): Int32Array {
  const closes = new Int32Array(text.length + 1).fill(-1);
  const next: Record<string, number> = { ">": -1, '"': -1, "'": -1 };
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text[i] ?? "";
    const seen = next[ch];
    if (seen === undefined) closes[i] = closes[i + 1] ?? -1;
    else if (ch === ">") closes[i] = i;
    else if (seen !== -1) closes[i] = closes[seen + 1] ?? -1;
    // An unclosed quote ends at the first `>`, or else at the end so attribute text cannot leak.
    else closes[i] = next[">"] === -1 ? text.length - 1 : (next[">"] ?? -1);
    if (seen !== undefined) next[ch] = i;
  }
  return closes;
}

// A tag opens with `!`, `?`, or a name of letters, digits and hyphens followed by
// whitespace, `/` or `>` and then attribute-like content; `a<b+1` and `y && z` are prose.
const HTML_TAG_START =
  /(?:[!?]|\/?[A-Za-z][A-Za-z0-9-]*(?:[/>]|\s+(?:[/>]|[A-Za-z_:@][^\s"'<>/=&]*(?:[\s=/>]|$))))/y;

function isHtmlTagStart(text: string, at: number): boolean {
  HTML_TAG_START.lastIndex = at + 1;
  return HTML_TAG_START.test(text);
}

function stripHtmlTags(text: string): string {
  let out = "";
  let i = 0;
  let closes: Int32Array | undefined;
  while (i < text.length) {
    if (text[i] === "<" && isHtmlTagStart(text, i)) {
      let close: number;
      if (text.startsWith("<!--", i)) {
        const end = text.indexOf("-->", i + 4);
        close = end === -1 ? text.length - 1 : end + 2;
      } else {
        closes ??= htmlTagCloses(text);
        close = closes[i + 1] ?? -1;
      }
      if (close !== -1) {
        out += " ";
        i = close + 1;
        continue;
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

function takeEscapes(text: string, stash: (payload: string) => string): string {
  return text.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, (_match, ch: string) =>
    stash(ch),
  );
}

const OPEN_FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Source window for a preview. Messages that already fit are returned whole
 * so a normal reply is unchanged. Past the cap, leading whitespace is skipped
 * first — otherwise a pad of spaces consumes the window and the body vanishes.
 */
function boundedPreviewSource(
  markdown: string,
  maxSource: number,
): { text: string; truncated: boolean } {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  if (normalized.length <= maxSource) return { text: normalized, truncated: false };
  const body = normalized.trimStart();
  if (body.length <= maxSource) return { text: body, truncated: false };
  return { text: truncatePlainText(body, maxSource), truncated: true };
}

function takeFencedCode(
  text: string,
  stash: (payload: string) => string,
  truncated: boolean,
): string {
  const lines = text.split("\n");
  const fences = lines.map((line) => {
    const [, marker = "", info = ""] = OPEN_FENCE.exec(line) ?? [];
    const char = marker.charAt(0);
    return { char, length: marker.length, info, closes: char !== "" && !info.trim() };
  });
  // The longest closing fence below each opener, so one that nothing closes costs no scan.
  const below = new Map<number, number>();
  const longest: Record<string, number> = {};
  for (let i = lines.length - 1; i >= 0; i--) {
    const { char, length, closes } = fences[i]!;
    if (!char) continue;
    below.set(i, longest[char] ?? 0);
    if (closes) longest[char] = Math.max(longest[char] ?? 0, length);
  }
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = fences[i];
    if (!open?.char || (open.char === "`" && open.info.includes("`"))) {
      out.push(lines[i] ?? "");
      continue;
    }
    if ((below.get(i) ?? 0) < open.length) {
      // The cap removed the closing fence. Keep the body verbatim: the opener
      // stays out of the preview, and later passes cannot strip the code.
      if (truncated) {
        out.push(stash(lines.slice(i + 1).join("\n")));
        break;
      }
      out.push(lines[i] ?? "");
      continue;
    }
    let close = i + 1;
    for (let fence = fences[close]; fence; fence = fences[++close])
      if (fence.closes && fence.char === open.char && fence.length >= open.length) break;
    out.push(stash(lines.slice(i + 1, close).join("\n")));
    i = close;
  }
  return out.join("\n");
}

function takeInlineCode(text: string, stash: (payload: string) => string): string {
  // Where each length of backtick run last stands: a run without a later twin closes nowhere.
  const last = new Map<number, number>();
  for (const run of text.matchAll(/`+/g)) last.set(run[0].length, run.index);
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] !== "`") {
      out += text[i];
      i += 1;
      continue;
    }
    let n = 0;
    while (text[i + n] === "`") n += 1;
    if ((last.get(n) ?? i) <= i) {
      out += text.slice(i, i + n);
      i += n;
      continue;
    }
    const close = findInlineCodeClose(text, i + n, n);
    out += stash(text.slice(i + n, close));
    i = close + n;
  }
  return out;
}

function findInlineCodeClose(text: string, from: number, n: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] !== "`") continue;
    let m = 0;
    while (text[i + m] === "`") m += 1;
    if (m === n) return i;
    i += m - 1;
  }
  return -1;
}

/** Links as their labels, and images as their descriptions unless those are left out. */
function takeLinks(text: string, skipImages: boolean): string {
  if (!text.includes("](")) return text;
  const closeBracket = closerAt(text, "[", "]");
  const closeParen = closerAt(text, "(", ")");
  // The labels being read, innermost last: where each ends, and where the text goes on after it.
  const labels: Array<{ end: number; next: number }> = [];
  let out = "";
  let i = 0;
  while (i < text.length) {
    const label = labels.at(-1);
    if (label?.end === i) {
      labels.pop();
      i = label.next;
      continue;
    }
    const image = text[i] === "!" && text[i + 1] === "[";
    if (image || text[i] === "[") {
      const open = image ? i + 1 : i;
      const end = closeBracket[open];
      const destEnd = end !== undefined && text[end + 1] === "(" ? closeParen[end + 1] : undefined;
      if (end !== undefined && destEnd !== undefined && destEnd < (label?.end ?? text.length)) {
        if (image && skipImages) {
          i = destEnd + 1;
          continue;
        }
        labels.push({ end, next: destEnd + 1 });
        i = open + 1;
        continue;
      }
    }
    out += text[i];
    i += 1;
  }
  return out;
}

function closerAt(text: string, open: string, close: string): Array<number | undefined> {
  const closeAt: Array<number | undefined> = Array.from({ length: text.length });
  const stack: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === open) stack.push(i);
    else if (text[i] === close) {
      const start = stack.pop();
      if (start !== undefined) closeAt[start] = i;
    }
  }
  return closeAt;
}
