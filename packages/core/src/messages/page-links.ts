import type { MessageBlock } from "@rakazo/contracts";

const PAGE_ID = /^\(page:([A-Za-z0-9_-]{1,64})\)/;
// A phone number, street address or date the bot marked for the mobile app, with the event's name
// in quotes; everywhere else it is only its words.
const MARK =
  /\((?:phone:[^A-Za-z\s()"\\]|address:[^\s()"\\]|event:\d)(?:"(?:\\.|[^"\\])*"|\([^()"\\]*\)|[^()"\\])*(?:\s'(?:\\.|[^'\\])*'\s*)?\)/sy;
const BLANK_LINE = /\n[ \t\r]*\n/g;
// Markdown escapes only ASCII punctuation; any other backslash is part of the title.
const ESCAPED = /\\([!-/:-@[-`{-~])/g;

type FenceContainer = { end: number; later?: Record<"`" | "~", number[]> };

/**
 * A code span closes at the next run of the same length. A fence closes at the next line in
 * its container with the same marker, at least as many characters, and no trailing text.
 * Unclosed fences skip to the end of their container. Closer lookup never rescans the text.
 */
function codeSkips(text: string): Int32Array {
  const starts: number[] = [];
  const ends: number[] = [];
  const fences: (FenceContainer | undefined)[] = [];
  // Only a fence line with nothing but spaces after it can close a block; text after it opens one.
  const closes: boolean[] = [];
  const root: FenceContainer = { end: text.length };
  const containers = [root];
  const quoteMarker = / {0,3}>[ \t]?/y;
  let lineStart = 0;
  let contentStart = 0;
  for (let at = 0; at < text.length; at++) {
    if (at === lineStart) {
      contentStart = at;
      quoteMarker.lastIndex = at;
      let depth = 0;
      while (quoteMarker.test(text)) {
        contentStart = quoteMarker.lastIndex;
        depth++;
      }
      // A fenced block cannot continue after its explicit quote markers end.
      while (containers.length > depth + 1) containers.pop()!.end = at;
      while (containers.length < depth + 1) containers.push({ end: text.length });
    }
    const char = text.charCodeAt(at);
    if (char === 10 || (char === 13 && text.charCodeAt(at + 1) !== 10)) lineStart = at + 1;
    if ((char !== 96 && char !== 126) || text.charCodeAt(at - 1) === char) continue;
    let end = at + 1;
    while (text.charCodeAt(end) === char) end++;
    const fence =
      end - at >= 3 && at - contentStart <= 3 && text.slice(contentStart, at).trim() === "";
    // Tildes mark only fences; a shorter run is plain text.
    if (char === 126 && !fence) continue;
    starts.push(at);
    ends.push(end);
    fences.push(fence ? containers.at(-1) : undefined);
    let rest = end;
    if (fence) while (text[rest] === " " || text[rest] === "\t") rest++;
    const after = text.charCodeAt(rest);
    closes.push(fence && (rest === text.length || after === 10 || after === 13));
  }
  const skipTo = new Int32Array(text.length);
  const nextOfLength = new Map<number, number>();
  // Later fences, nearest on top, each longer than every fence above it: a shorter one behind a
  // nearer fence at least as long can close no earlier fence, so it leaves for good.
  const fenceLength = (index: number) => ends[index]! - starts[index]!;
  for (let index = starts.length - 1; index >= 0; index--) {
    const start = starts[index]!;
    const length = ends[index]! - start;
    const char = text[start] === "`" ? "`" : "~";
    const container = fences[index];
    let closer = -1;
    if (container) {
      container.later ??= { "`": [], "~": [] };
      const later = container.later[char];
      if (closes[index]) {
        while (later.length && fenceLength(later.at(-1)!) < length) later.pop();
        closer = later.at(-1) ?? -1;
        later.push(index);
      } else {
        // It closes nothing, so it keeps every later fence for earlier ones: the lengths only grow
        // down the stack, so the nearest long enough is found by halving.
        let low = 0;
        let high = later.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          if (fenceLength(later[middle]!) >= length) low = middle + 1;
          else high = middle;
        }
        closer = low > 0 ? later[low - 1]! : -1;
      }
    } else closer = nextOfLength.get(length) ?? -1;
    // Quoted tildes do not participate in the existing code-span scan.
    if (char === "`" || container === root) nextOfLength.set(length, index);
    skipTo[start] = closer >= 0 ? ends[closer]! : (container?.end ?? ends[index]!);
  }
  return skipTo;
}

/** Where each `open` closes, in one pass that skips escaped characters. */
export function closerAt(text: string, open: string, close: string): Array<number | undefined> {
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

/** `label` is the words as written, and `target` what a mark points at. */
type AppLink = {
  start: number;
  end: number;
  label: string;
  title: string;
  target: string;
  pageId?: string;
};

/** The page links and marks outside code, in one linear pass so no input can make it slow. */
function* appLinks(text: string): Generator<AppLink> {
  const skips = text.includes("`") || text.includes("~~~") ? codeSkips(text) : null;
  const closers = closerAt(text, "[", "]");
  let paragraphEnd = -1;
  let at = 0;
  while (at < text.length) {
    const char = text[at];
    if (char === "\\") {
      at += 2;
      continue;
    }
    if (char === "`" || char === "~") {
      // A backtick or tilde after an escape, inside a run or not opening a fence, is plain text.
      at = skips?.[at] || at + 1;
      continue;
    }
    const close = char === "[" ? closers[at] : undefined;
    if (close === undefined || text[close + 1] !== "(") {
      at += 1;
      continue;
    }
    if (paragraphEnd < at) {
      BLANK_LINE.lastIndex = at;
      paragraphEnd = BLANK_LINE.exec(text)?.index ?? text.length;
    }
    const page = PAGE_ID.exec(text.slice(close + 1, close + 2 + 6 + 64 + 1));
    MARK.lastIndex = close + 1;
    const link = page ?? MARK.exec(text);
    const end = close + 1 + (link?.[0].length ?? 0);
    if (!link || end > paragraphEnd) {
      at += 1;
      continue;
    }
    const label = text.slice(at + 1, close);
    const title = label.replace(ESCAPED, "$1");
    yield { start: at, end, label, title, target: link[0].slice(1, -1), pageId: page?.[1] };
    at = end;
  }
}

function replaceLinks(text: string, write: (link: AppLink) => string | undefined): string {
  if (!text.includes("](")) return text;
  let out = "";
  let copied = 0;
  for (const link of appLinks(text)) {
    const written = write(link);
    if (written === undefined) continue;
    out += text.slice(copied, link.start) + written;
    copied = link.end;
  }
  return out + text.slice(copied);
}

/**
 * The bot's phone, address and date marks as their words; page links stay links. With `markdown`, for text
 * that is still read as Markdown, a day such as "18." is escaped so it starts no numbered list.
 */
export function marksAsWords(text: string, { markdown = false } = {}): string {
  return replaceLinks(text, ({ pageId, title, label }) => {
    if (pageId) return undefined;
    return markdown ? label.replace(/^(\s*\d+)(?=[.)]\s)/, "$1\\") : title;
  });
}

/**
 * The bot's marks as links every Markdown reader accepts: no spaces or brackets in what they point
 * at, and an event's name after a "#", so two events at the same time stay apart.
 */
export function marksAsLinks(text: string): string {
  return replaceLinks(text, ({ pageId, label, target }) =>
    pageId ? undefined : `[${label}](${markUrl(target)})`,
  );
}

function markUrl(target: string): string {
  const scheme = target.slice(0, target.indexOf(":"));
  if (scheme !== "event")
    return inUrl(target.trim().replace(/\s+/g, scheme === "address" ? "+" : ""), /[()<>"\\`|&]/g);
  const [, time = target, name = ""] = /^(\S+)\s+["'“](.*)["'”]\s*$/s.exec(target) ?? [];
  const title = name.replace(ESCAPED, "$1").replace(/\s+/g, " ").trim();
  return inUrl(time, /[\s()<>"\\`|&]/g) + (title && `#${inUrl(title, /[\s()<>"\\`|&%#]/g)}`);
}

function inUrl(text: string, unsafe: RegExp): string {
  return text.replace(unsafe, (char) =>
    char === "(" ? "%28" : char === ")" ? "%29" : encodeURIComponent(char),
  );
}

/**
 * `[title](page:<id>)` links as their titles, or as `link` writes them, and marks as their words.
 * Code spans and fenced blocks are left as written.
 */
export function pageLinksAsTitles(
  text: string,
  link?: (page: { id: string; title: string }) => string,
): string {
  return replaceLinks(text, ({ pageId, title }) =>
    pageId && link ? link({ id: pageId, title }) : title,
  );
}

/** Where to cut the text at `offset` or before, so that no page link or mark is left half. */
export function outsideLink(text: string, offset: number): number {
  for (const { start, end } of appLinks(text)) {
    if (start >= offset) break;
    if (end > offset) return start;
  }
  return offset;
}

/** Each page once, first place kept: a list that shifted between reads can repeat one. */
export function uniquePages<T extends { id: string }>(pages: readonly T[]): T[] {
  const seen = new Set<string>();
  return pages.filter((page) => !seen.has(page.id) && Boolean(seen.add(page.id)));
}

/**
 * Each page's newest card in a thread, as `messageId:version`. `ownerOf` names the message a
 * card is drawn under where page-only messages fold into the reply after them.
 */
export function newestPageCards(
  messages: readonly { id: string; blocks: readonly MessageBlock[] }[],
  ownerOf: (messageId: string) => string = (id) => id,
): Map<string, string> {
  const newest = new Map<string, string>();
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.kind === "page")
        newest.set(block.pageId, `${ownerOf(message.id)}:${block.version}`);
    }
  }
  return newest;
}

/**
 * Whether a later card in the same thread shows this page, so this one reads "Updated below".
 * A newer version saved with no card here, such as a routine's refresh, does not count.
 */
export function pageCardSuperseded(
  newest: ReadonlyMap<string, string>,
  messageId: string,
  block: { pageId: string; version: number },
): boolean {
  const latest = newest.get(block.pageId);
  return latest !== undefined && latest !== `${messageId}:${block.version}`;
}

/** The newest card for the page: a reply to it gives the bot an id that outlives renames. */
export function pageReplyTargetId(
  messages: readonly { id: string; blocks: readonly MessageBlock[] }[],
  pageId: string,
): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.id.includes(":")) continue;
    if (message.blocks.some((block) => block.kind === "page" && block.pageId === pageId)) {
      return message.id;
    }
  }
  return null;
}

/**
 * A message sent about a page: a reply to its card in this chat, or a link naming the page when
 * the chat has none loaded. A reply the user picked themselves is left as they chose it.
 */
export function pageReply(
  text: string,
  messages: readonly { id: string; blocks: readonly MessageBlock[] }[],
  page: { id: string; title: string } | null,
  chosenReplyId?: string,
): { text: string; replyToMessageId?: string } {
  if (!page || chosenReplyId) return { text };
  const target = pageReplyTargetId(messages, page.id);
  if (target) return { text, replyToMessageId: target };
  return { text: `${quotePageContent(pageLink(page))}\n\n${text}` };
}

/** Keep every page-authored line inside the quote, including blank lines. */
export function quotePageContent(text: string) {
  return text.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/^/gm, "> ");
}

/** A Markdown link naming the page, to `page:<id>` unless given where it goes. */
export function pageLink(page: { id: string; title: string }, href = `page:${page.id}`): string {
  return `[${page.title.replace(/[\r\n\u2028\u2029]+/g, " ").replace(/[\\[\]]/g, "\\$&")}](${href})`;
}
