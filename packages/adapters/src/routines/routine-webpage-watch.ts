import type { RoutineWatchState } from "@rakazo/contracts";
import { WATCH_PAGE_TEXT_MAX } from "@rakazo/contracts";
import { flatProductText } from "@rakazo/core";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { SafeWebFetchOptions } from "../web/web-ssrf.js";
import { decodeWebText } from "../web/web-ssrf.js";
import { fetchWatchedPage } from "./routine-page-fetch.js";
import {
  MISSING_PAGE_TEXT,
  NO_VISIBLE_TEXT,
  OVERSIZED_FIRST_LINE,
  webpageDetail,
} from "./routine-watch.prompt.js";
import { RoutineWatchError } from "./routine-watch-errors.js";
import { compareReading, sha256 } from "./routine-watch-reading.js";

/** Elements a reader never sees on the page, or sees only when a browser cannot show the page. */
const UNSEEN_TAGS = new Set(
  "annotation annotation-xml area audio base basefont bgsound canvas datalist embed iframe link meta meter noembed noframes noscript param progress rp script source style svg title track video".split(
    " ",
  ),
);
/** Inputs that show a picture, a mark or dots; any other shows its value. */
const WORDLESS_INPUTS = new Set("checkbox color file hidden image password radio range".split(" "));
/** Inputs that never show a placeholder; any other does while it is empty. */
const NO_PLACEHOLDER_INPUTS = new Set(
  "button date datetime-local month reset submit time week".split(" "),
);
/** A number field stays empty for anything else. */
const FIELD_NUMBER = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?$/i;
/** Elements that continue the line they are in; any other starts a new one. */
const INLINE_TAGS = new Set(
  "a abbr b bdi bdo cite code data del dfn em font i img ins kbd label mark q s samp small span strong sub sup time tt u var wbr".split(
    " ",
  ),
);
/** Cells and fields stay on their line, apart from the words beside them. */
const SAME_LINE_TAGS = new Set(["input", "td", "th"]);
/**
 * More elements than 2 MB of real markup holds. HTML repeats unclosed formatting in every later
 * paragraph, so a small hostile page could otherwise fill the memory.
 */
const MAX_ELEMENTS = 500_000;
type Visibility = "visible" | "hidden" | "suppressed";
/** What a closed dropdown shows, known once its options are read. */
type Dropdown = { shown?: string };
type OpenElement = {
  nodes: PageNode[];
  next: number;
  visibility: Visibility;
  preformatted: boolean;
  gap: string;
  tagName?: string;
  dropdown?: Dropdown;
  /** In an option the dropdown shows. */
  shown?: boolean;
  disabled?: boolean;
};
type PageNode = DefaultTreeAdapterTypes.ChildNode | { value: string };

async function parsePage(source: string, xhtml: boolean) {
  const { defaultTreeAdapter, html, parse, parseFragment } = await import("parse5");
  let elements = 0;
  const count = () => {
    elements += 1;
    if (elements > MAX_ELEMENTS)
      throw new RoutineWatchError("The web page's markup is too complex to check.");
  };
  const treeAdapter: typeof defaultTreeAdapter = {
    ...defaultTreeAdapter,
    createElement(name, namespace, attributes) {
      count();
      return defaultTreeAdapter.createElement(name, namespace, attributes);
    },
  };
  if (!xhtml) return parse(source, { treeAdapter });

  // HTML rules would leave XHTML's <script/> open and lose the rest of the page.
  const { SaxesParser } = await import("saxes");
  const page = treeAdapter.createDocument();
  const open: DefaultTreeAdapterTypes.ParentNode[] = [page];
  const parser = new SaxesParser();
  parser.ENTITIES = new Proxy(parser.ENTITIES, {
    get(known, name: string) {
      const [text] = known[name] ? [] : parseFragment(`&${name};`).childNodes;
      return text && "value" in text ? text.value : known[name];
    },
  });
  // A page that is not well-formed is read as far as it goes, so its faults use up the same limit.
  parser.on("error", count);
  parser.on("opentag", ({ name, attributes }) => {
    const attrs = Object.entries(attributes).map(([key, value]) => ({ name: key, value }));
    const element = treeAdapter.createElement(name, html.NS.HTML, attrs);
    treeAdapter.appendChild(open.at(-1)!, element);
    open.push(element);
  });
  parser.on("closetag", () => open.pop());
  const addText = (text: string) => treeAdapter.insertText(open.at(-1)!, text);
  parser.on("text", addText);
  parser.on("cdata", addText);
  parser.write(source).close();
  return page;
}

/** A page's visible text, one block per line with its whitespace collapsed, read as browsers do. */
export async function pageTextLines(source: string, xhtml = false) {
  const page = await parsePage(source, xhtml);
  let text = "";
  let hasHiddenText = false;
  // A list of open elements instead of recursion, which a deeply nested page would overflow.
  const open: OpenElement[] = [
    {
      nodes: page.childNodes,
      next: 0,
      visibility: "visible",
      preformatted: false,
      gap: "",
    },
  ];
  while (open.length) {
    const parent = open.at(-1)!;
    const node = parent.nodes[parent.next];
    parent.next += 1;
    if (!node) {
      if (parent.tagName === "select" && parent.visibility === "visible")
        text += `\n${parent.dropdown?.shown?.replace(/\s+/g, " ") ?? ""}`;
      text += parent.gap;
      open.pop();
    } else if ("value" in node) {
      if (parent.shown && parent.dropdown) parent.dropdown.shown += node.value;
      if (parent.visibility === "visible")
        text += parent.preformatted ? node.value : node.value.replace(/\s+/g, " ");
      else if (!hasHiddenText) hasHiddenText = Boolean(flatProductText(node.value));
    } else if ("tagName" in node && !UNSEEN_TAGS.has(node.tagName)) {
      const { tagName, attrs } = node;
      const attribute = (name: string) => attrs.find((attr) => attr.name === name)?.value;
      let nodes: PageNode[] = node.childNodes;
      if (tagName === "template") {
        const mode = attribute("shadowrootmode")?.toLowerCase();
        if (!("content" in node) || (mode !== "open" && mode !== "closed")) continue;
        nodes = node.content.childNodes;
      } else if (tagName === "input") {
        const value = inputWords(attribute);
        nodes = value ? [{ value }] : [];
      }
      const disabled = attribute("disabled") !== undefined;
      let { dropdown, shown } = parent;
      if (tagName === "select") {
        const closed = attribute("multiple") === undefined && !(Number(attribute("size")) > 1);
        dropdown = closed ? {} : undefined;
      } else if (tagName === "option" && dropdown) {
        // The last selected option, else the first that can be chosen. Even a hidden one shows.
        const first = dropdown.shown === undefined && !disabled && !parent.disabled;
        if (attribute("selected") !== undefined || first) {
          dropdown.shown = attribute("label") ?? "";
          shown = !dropdown.shown;
        }
      }
      const visibility = visibilityOf(tagName, attribute, parent.visibility);
      if (visibility === "suppressed" && hasHiddenText && !dropdown) continue;
      const inline =
        INLINE_TAGS.has(tagName) ||
        (!nodes.length && (tagName === "input" || tagName.includes("-")));
      const gap =
        visibility !== "visible" || inline ? "" : SAME_LINE_TAGS.has(tagName) ? " " : "\n";
      text += gap;
      open.push({
        nodes,
        next: 0,
        visibility,
        preformatted: parent.preformatted || tagName === "pre",
        gap,
        tagName,
        dropdown,
        shown,
        disabled: tagName === "optgroup" && disabled,
      });
    }
  }
  return { lines: textLines(text), hasHiddenText };
}

function inputWords(attribute: (name: string) => string | undefined) {
  const type = attribute("type")?.toLowerCase() ?? "text";
  if (WORDLESS_INPUTS.has(type)) return;
  const value = attribute("value");
  if (value && (type !== "number" || FIELD_NUMBER.test(value))) return value;
  return NO_PLACEHOLDER_INPUTS.has(type) ? undefined : attribute("placeholder");
}

function withoutComments(style: string) {
  let result = "";
  let start = 0;
  for (;;) {
    const comment = style.indexOf("/*", start);
    if (comment < 0) return result + style.slice(start);
    result += style.slice(start, comment);
    const end = style.indexOf("*/", comment + 2);
    if (end < 0) return result;
    start = end + 2;
  }
}

/** Visibility can be restored by a child; a suppressed subtree cannot. */
function visibilityOf(
  tag: string,
  attribute: (name: string) => string | undefined,
  parent: Visibility,
): Visibility {
  if (parent === "suppressed") return parent;
  const style = withoutComments(attribute("style") ?? "")
    .toLowerCase()
    .replace(/\s+/g, "");
  // The last value of a property counts, unless only an earlier one is !important.
  const values = new Map<string, string>();
  for (const rule of style.split(";")) {
    const [property = "", value = ""] = rule.split(":");
    if (value.endsWith("!important") || !values.get(property)?.endsWith("!important"))
      values.set(property, value);
  }
  const property = (name: string) => values.get(name)?.replace("!important", "");
  const display = property("display");
  const hidden = attribute("hidden")?.toLowerCase();
  const concealed =
    (hidden !== undefined && hidden !== "until-found") ||
    (tag === "dialog" ? attribute("open") === undefined : attribute("popover") !== undefined);
  if ((display ? display === "none" : concealed) || property("content-visibility") === "hidden")
    return "suppressed";
  const visibility = property("visibility");
  if (visibility === "visible" || visibility === "initial") return "visible";
  return visibility === "hidden" || visibility === "collapse" ? "hidden" : parent;
}

const textLines = (text: string) => text.split("\n").flatMap((line) => flatProductText(line) ?? []);

/** Reads a public web page and compares its visible text with the last check's. */
export async function checkWebpage(
  http: Pick<SafeWebFetchOptions, "fetch" | "resolveHostname"> | undefined,
  watch: { url: string },
  previous: RoutineWatchState | null,
  now: Date,
  routineId: string,
): Promise<{ changed: boolean; state: RoutineWatchState; notice?: string }> {
  const { body, contentType } = await fetchWatchedPage(http, watch.url, routineId, {
    name: "web page",
    failureEvent: "routine.webpage_check_failed",
    // Servers that offer both send HTML. A site with only XHTML sends it unasked.
    accept: "text/html,text/plain;q=0.8",
    // Where a cut falls moves with the markup before it, which would read as a change.
    truncate: false,
  });
  const [type = ""] = (contentType ?? "text/html").trim().toLowerCase().split(";");
  const xhtml = type.startsWith("application/xhtml+xml");
  // Read as a page, a feed loses its titles.
  if (!xhtml && (!type.startsWith("text/") || type.includes("xml")))
    throw new RoutineWatchError("The address is not a web page.");
  // XHTML may name its encoding only in its first line. A charset in the header still comes first.
  const encoding =
    xhtml &&
    /^<\?xml\s[^>]*?\bencoding\s*=\s*["'](?!utf-?16)([\w:.-]+)/i.exec(
      Buffer.from(body.subarray(0, 1024)).toString("latin1"),
    )?.[1];
  const decoded = decodeWebText(
    body,
    encoding ? `${contentType}; charset=${encoding}` : contentType,
  );
  const { lines, hasHiddenText } = type.startsWith("text/plain")
    ? { lines: textLines(decoded), hasHiddenText: false }
    : await pageTextLines(decoded, xhtml);
  if (!lines.length && !hasHiddenText)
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
  // Hidden text may be an alert waiting to show or an app that only loads in a browser. HTML does
  // not tell them apart, so the check goes on and the owner hears once that it sees nothing.
  const quiet = lines.length ? null : NO_VISIBLE_TEXT;
  const detail = changed && previous ? describeChange(previous, lines, pageText) : quiet;
  const notice = quiet && previous?.fingerprint !== state.fingerprint ? quiet : undefined;
  return { changed, state: { ...state, detail, pageText }, notice };
}

/** What a page check last read, which a failed check carries over so the next can compare. */
export function keptPageReading(
  state: RoutineWatchState | undefined,
): Pick<RoutineWatchState, "restock" | "pageText"> {
  return {
    ...(state?.restock ? { restock: state.restock } : {}),
    ...(state?.pageText !== undefined ? { pageText: state.pageText } : {}),
  };
}

/** The whole lines at the start of a page's text that a check keeps. */
function keptText(text: string): string {
  if (text.length <= WATCH_PAGE_TEXT_MAX) return text;
  return text.slice(0, Math.max(0, text.lastIndexOf("\n", WATCH_PAGE_TEXT_MAX)));
}

function describeChange(previous: RoutineWatchState, lines: string[], pageText: string): string {
  const kept = previous.pageText;
  if (kept === undefined) return MISSING_PAGE_TEXT;
  const before = kept ? kept.split("\n") : [];
  // The fingerprint covers the whole text, so it matches only when all of it was kept.
  const partial = sha256(kept) !== previous.fingerprint;
  if (partial && !kept) return OVERSIZED_FIRST_LINE;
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
