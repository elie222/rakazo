const SPACE = /\s/u;
const BODY = "[data-quote-message-id]";
/** Elements that start a new line, where a selection holds a line break the text nodes lack. */
const LINE_START =
  /^(?:ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|BR|DD|DETAILS|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|H[1-6]|HEADER|HR|LI|OL|P|PRE|SECTION|SUMMARY|TABLE|TD|TH|TR|UL)$/u;

type Unit = { node: Text; at: number };

/**
 * The characters of a quotable body with every run of spaces collapsed to one, each with the text
 * node and offset it came from, so a match maps back to the DOM across bold, code and links.
 * Where a new line starts (another paragraph, list item, cell or a line break) a space stands in
 * for the line break, mapped to the character before it.
 */
function bodyChars(body: Element) {
  const walker = body.ownerDocument.createTreeWalker(
    body,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
  );
  let text = "";
  const units: Unit[] = [];
  let lineStart = false;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (current.nodeType === Node.ELEMENT_NODE) {
      if (LINE_START.test((current as Element).tagName)) lineStart = true;
      continue;
    }
    const node = current as Text;
    // Text a reader cannot see (a screen-reader table summary) is not part of what they selected.
    if (node.parentElement?.closest("[aria-hidden='true'], .rk-sr-only")) continue;
    const value = node.nodeValue ?? "";
    for (let at = 0; at < value.length; at++) {
      const char = value.charAt(at);
      const space = SPACE.test(char);
      if (space && (!text || text.endsWith(" "))) continue;
      const before = units.at(-1);
      if (lineStart && !space && before && !text.endsWith(" ")) {
        text += " ";
        units.push(before);
      }
      lineStart = false;
      text += space ? " " : char;
      units.push({ node, at });
    }
  }
  return { text, units };
}

/**
 * Where `quote` starts and ends in `text`, as indexes into `text`. A quote is plain text taken
 * from a selection: it keeps line breaks where the page had separate paragraphs, list items or
 * table cells, which `bodyChars` marks with a space. A match with the spacing kept wins, so
 * "apart" never lands on "a part"; only then is every space left out on both sides.
 */
function locate(text: string, quote: string): [number, number] | null {
  const spaced = quote.replace(/\s+/gu, " ").trim();
  if (!spaced) return null;
  const exact = text.indexOf(spaced);
  if (exact !== -1) return [exact, exact + spaced.length - 1];
  const kept: number[] = [];
  let bare = "";
  for (let at = 0; at < text.length; at++) {
    if (text.charAt(at) === " ") continue;
    bare += text.charAt(at);
    kept.push(at);
  }
  const needle = spaced.replaceAll(" ", "");
  const at = bare.indexOf(needle);
  const first = kept[at];
  const last = kept[at + needle.length - 1];
  return at === -1 || first === undefined || last === undefined ? null : [first, last];
}

/**
 * The DOM range covering `quote` in the rendered body of message `messageId` under `row`, or null
 * when it is not there (the message changed, or the quote was taken from another rendering).
 * Only the message's own quotable text is searched, so the reply preview inside the same row and
 * the other messages that share it never match. The first occurrence wins: a saved quote records
 * its text but not where in the message it was taken from.
 */
export function findQuotedRange(row: ParentNode, messageId: string, quote: string): Range | null {
  if (!quote.trim()) return null;
  for (const body of row.querySelectorAll(BODY)) {
    if ((body as HTMLElement).dataset.quoteMessageId !== messageId) continue;
    const { text, units } = bodyChars(body);
    const match = locate(text, quote);
    if (!match) continue;
    const first = units[match[0]];
    const last = units[match[1]];
    if (!first || !last) continue;
    const range = body.ownerDocument.createRange();
    range.setStart(first.node, first.at);
    range.setEnd(last.node, last.at + 1);
    return range;
  }
  return null;
}
