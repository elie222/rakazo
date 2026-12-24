import type { RoutineWatchState } from "@rakazo/contracts";
import { WATCH_PAGE_TEXT_MAX } from "@rakazo/contracts";
import { flatProductText } from "@rakazo/core";
import type { SafeWebFetchOptions } from "../web/web-ssrf.js";
import { decodeWebText } from "../web/web-ssrf.js";
import { fetchWatchedPage } from "./routine-page-fetch.js";
import { closingTag, tagAttributes, tagEnd, tagName, VOID_TAGS } from "./routine-restock-page.js";
import { webpageDetail } from "./routine-watch.prompt.js";
import { RoutineWatchError } from "./routine-watch-errors.js";
import { compareReading, sha256 } from "./routine-watch-reading.js";

/** Elements a reader never sees whose content is text rather than tags. */
const RAW_TAGS = new Set(["script", "style", "title"]);
/** Other elements whose content a reader never sees on the page. */
const HIDDEN_TAGS = new Set(["noscript", "svg", "template"]);
/** Elements whose end tag may be left out, with the tags that end them by opening. */
const ENDED_BY: Record<string, string[]> = {
  p: "address article aside blockquote center details dialog div dl fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr main menu nav ol p pre search section summary table ul".split(
    " ",
  ),
  li: ["li"],
  option: ["option", "optgroup"],
  dt: ["dt", "dd"],
  dd: ["dt", "dd"],
  tr: ["tr", "tbody", "tfoot"],
  td: ["td", "th", "tr", "tbody", "tfoot"],
  th: ["td", "th", "tr", "tbody", "tfoot"],
};
/** Elements whose content never ends an element around them. */
const SCOPE_TAGS = ["ul", "ol", "menu", "dl", "table", "button", "svg", "template"];
/** Elements that continue the line they are in; any other starts a new one. */
const INLINE_TAGS = new Set(
  "a abbr b bdi bdo cite code data del dfn em font i img ins kbd label mark q s samp small span strong sub sup time tt u var wbr".split(
    " ",
  ),
);
/** Cells stay on their row's line. */
const CELL_TAGS = new Set(["td", "th"]);

/**
 * A page's visible text, one block per line with its whitespace collapsed. A single forward pass
 * with no backtracking patterns, so a hostile page costs linear time.
 */
export async function pageTextLines(html: string): Promise<string[]> {
  // ASCII-only lowering keeps every index the same as in the page.
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  let text = "";
  let preformatted = false;
  let hidden: HiddenElement | undefined;
  let at = 0;
  while (at < html.length) {
    const found = lower.indexOf("<", at);
    const open = found === -1 ? html.length : found;
    if (!hidden) {
      const chunk = html.slice(at, open);
      text += preformatted ? chunk : chunk.replace(/\s+/g, " ");
    }
    if (open === html.length) break;
    if (lower.startsWith("<!--", open)) {
      const close = lower.indexOf("-->", open + 2);
      if (close === -1) break;
      at = close + 3;
      continue;
    }
    if (!/[a-z/!?]/.test(lower[open + 1] ?? "")) {
      if (!hidden) text += "<";
      at = open + 1;
      continue;
    }
    const closes = lower[open + 1] === "/";
    const nameAt = open + (closes ? 2 : 1);
    const end = tagEnd(html, nameAt);
    if (end === -1) break;
    const name = tagName(lower, nameAt, end);
    at = end + 1;
    if (RAW_TAGS.has(name)) {
      if (closes) continue;
      at = closingTag(lower, name, at);
      if (at === -1) break;
      continue;
    }
    const opens = !closes && !(name === "svg" && html[end - 1] === "/");
    if (hidden) {
      const count = hidden.open.get(name) ?? 0;
      if (closes && count) {
        hidden.open.set(name, count - 1);
        if (name === hidden.name && count === 1) hidden = undefined;
        continue;
      }
      if (!impliesEnd(hidden, name, closes)) {
        if (opens && !VOID_TAGS.has(name)) hidden.open.set(name, count + 1);
        continue;
      }
      hidden = undefined;
    }
    const unseen = HIDDEN_TAGS.has(name);
    if (opens && !VOID_TAGS.has(name) && (unseen || isHidden(html.slice(nameAt, end)))) {
      hidden = { name, open: new Map([[name, 1]]) };
      continue;
    }
    if (unseen) continue;
    if (CELL_TAGS.has(name)) text += " ";
    else if (!INLINE_TAGS.has(name)) text += "\n";
    if (name === "pre") preformatted = !closes;
  }
  const { JSDOM } = await import("jsdom");
  // With no tags left to read, parsing only decodes the entities.
  return textLines(JSDOM.fragment(text.replaceAll("<", "&lt;")).textContent ?? "");
}

/** An element being skipped, with how many of each element are open in it, itself included. */
type HiddenElement = { name: string; open: Map<string, number> };

/** Whether a tag ends a hidden element that left out its end tag, so the rest is still read. */
function impliesEnd({ name, open }: HiddenElement, tag: string, closes: boolean): boolean {
  if (!Object.hasOwn(ENDED_BY, name)) return false;
  // A block closing that did not open inside is around the hidden element.
  if (closes) return !INLINE_TAGS.has(tag);
  return ENDED_BY[name]!.includes(tag) && SCOPE_TAGS.every((scope) => !open.get(scope));
}

/** Whether a tag's own attributes hide its element; a stylesheet's rules are not read. */
function isHidden(tag: string): boolean {
  const attributes = tagAttributes(tag);
  if (attributes.has("hidden")) return true;
  const style = attributes.get("style")?.toLowerCase().replace(/\s+/g, "") ?? "";
  // The last value of a property is the one that counts.
  const values = new Map(
    style.split(";").map((rule) => [rule.split(":", 1)[0], rule.slice(rule.indexOf(":") + 1)]),
  );
  return (
    Boolean(values.get("display")?.startsWith("none")) ||
    Boolean(values.get("visibility")?.startsWith("hidden"))
  );
}

const textLines = (text: string) => text.split("\n").flatMap((line) => flatProductText(line) ?? []);

/** Reads a public web page and compares its visible text with the last check's. */
export async function checkWebpage(
  http: Pick<SafeWebFetchOptions, "fetch" | "resolveHostname"> | undefined,
  watch: { url?: string },
  previous: RoutineWatchState | null,
  now: Date,
  routineId: string,
): Promise<{ changed: boolean; state: RoutineWatchState }> {
  const { body, contentType } = await fetchWatchedPage(http, watch.url!, routineId, {
    name: "web page",
    failureEvent: "routine.webpage_check_failed",
    accept: "text/html,application/xhtml+xml,text/plain;q=0.8",
    // Where a cut falls moves with the markup before it, which would read as a change.
    truncate: false,
  });
  const type = contentType?.trim().toLowerCase() ?? "text/html";
  if (!type.startsWith("text/") && !type.startsWith("application/xhtml+xml"))
    throw new RoutineWatchError("The address is not a web page.");
  const decoded = decodeWebText(body, contentType);
  const lines = type.startsWith("text/plain") ? textLines(decoded) : await pageTextLines(decoded);
  if (!lines.length)
    throw new RoutineWatchError(
      "The web page has no text to compare. It may only load in a browser.",
    );
  const text = lines.join("\n");
  const pageText = keptText(text);
  const { changed, state } = compareReading(
    previous,
    { fingerprint: sha256(text), detail: null },
    now,
  );
  const detail = changed && previous ? describeChange(previous, lines, pageText) : state.detail;
  return { changed, state: { ...state, detail, pageText } };
}

/** What a page check last read, which a failed check carries over so the next can compare. */
export function keptPageReading(
  state: RoutineWatchState | null,
): Pick<RoutineWatchState, "restock" | "pageText"> {
  return {
    ...(state?.restock ? { restock: state.restock } : {}),
    ...(state?.pageText ? { pageText: state.pageText } : {}),
  };
}

/** The whole lines at the start of a page's text that a check keeps. */
function keptText(text: string): string {
  if (text.length <= WATCH_PAGE_TEXT_MAX) return text;
  return text.slice(0, Math.max(0, text.lastIndexOf("\n", WATCH_PAGE_TEXT_MAX)));
}

function describeChange(previous: RoutineWatchState, lines: string[], pageText: string): string {
  const kept = previous.pageText ?? "";
  const before = kept.split("\n");
  // The fingerprint covers the whole text, so it matches only when all of it was kept.
  const partial = sha256(kept) !== previous.fingerprint;
  let after = lines;
  if (partial) {
    // Text past the last line both checks kept may be old text that moved up, not new.
    const known = new Set(before);
    after = pageText.split("\n");
    after = after.slice(0, after.findLastIndex((line) => known.has(line)) + 1);
  }
  return webpageDetail(missingFrom(before, after), missingFrom(lines, before), partial);
}

/** The lines of `lines` that `other` lacks, counting repeats. */
function missingFrom(other: string[], lines: string[]): string[] {
  const left = new Map<string, number>();
  for (const line of other) left.set(line, (left.get(line) ?? 0) + 1);
  return lines.filter((line) => {
    const count = left.get(line) ?? 0;
    if (count) left.set(line, count - 1);
    return line && !count;
  });
}
