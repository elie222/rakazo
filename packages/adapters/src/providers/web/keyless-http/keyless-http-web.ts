import { Readability } from "@mozilla/readability";
import type {
  AdapterContext,
  WebFetchRequest,
  WebFetchResult,
  WebProvider,
  WebSearchHit,
  WebSearchRequest,
} from "@rakazo/adapter-kit";
import { WebProviderBusyError } from "@rakazo/adapter-kit";
import { decodeHtmlEntities } from "@rakazo/contracts";
import { productPhotoUrl } from "@rakazo/core";
import { isToolImage } from "../../../media/tool-result-image.js";
import {
  clampMaxChars,
  clampMaxResults,
  clampOffset,
  pageWindow,
} from "../../../web/web-limits.js";
import type { ResolveHostname } from "../../../web/web-ssrf.js";
import { decodeWebText, fetchSafeWebBytes, fetchSafeWebText } from "../../../web/web-ssrf.js";

export {
  clampMaxChars,
  clampMaxResults,
  DEFAULT_WEB_FETCH_MAX_CHARS,
  DEFAULT_WEB_SEARCH_MAX_RESULTS,
  MAX_WEB_FETCH_MAX_CHARS,
  MAX_WEB_SEARCH_RESULTS,
  MIN_WEB_FETCH_MAX_CHARS,
} from "../../../web/web-limits.js";

const DEFAULT_SEARCH_ENDPOINT = "https://html.duckduckgo.com/html/";
const SEARCH_UNAVAILABLE = "The web search service is unavailable. Try again later.";

export type KeylessHtmlSearchBackend = {
  id: string;
  endpoint: string;
  parse(html: string, maxResults: number): Promise<WebSearchHit[]>;
};

export type KeylessHttpWebOptions = {
  fetch?: typeof globalThis.fetch;
  resolveHostname?: ResolveHostname;
  searchBackend?: KeylessHtmlSearchBackend;
  searchTimeoutMs?: number;
  fetchTimeoutMs?: number;
  maxBufferBytes?: number;
  userAgent?: string;
};

/** HTML search backend using DuckDuckGo’s public HTML form. One keyless option, not the interface. */
export const duckDuckGoHtmlSearchBackend: KeylessHtmlSearchBackend = {
  id: "duckduckgo-html",
  endpoint: DEFAULT_SEARCH_ENDPOINT,
  parse: parseDuckDuckGoResults,
};

/** Data and code. Read as a web page it would lose indentation, empty columns and `<...>`. */
const AS_WRITTEN_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "text/css",
  "text/javascript",
  "text/typescript",
  "text/yaml",
  "application/json",
  "application/x-ndjson",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/sql",
  "application/x-sh",
]);
/** Source code goes by names like `text/x-python`; servers use `text/x-server-parsed-html` for pages. */
const AS_WRITTEN_NAMES = /^text\/x-(?!.*html)|\+(?:json|yaml)$/;

/** Every PDF starts with `%PDF-`, whatever type the server labels it. */
function isPdf(body: Uint8Array): boolean {
  return new TextDecoder().decode(body.subarray(0, 5)) === "%PDF-";
}

/** No API key, no sandbox, no JS execution. */
export class KeylessHttpWebProvider implements WebProvider {
  private readonly fetchImpl?: typeof globalThis.fetch;
  private readonly resolveHostname?: ResolveHostname;
  private readonly searchBackend: KeylessHtmlSearchBackend;
  private readonly searchTimeoutMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly userAgent: string;

  constructor(options: KeylessHttpWebOptions = {}) {
    this.fetchImpl = options.fetch;
    this.resolveHostname = options.resolveHostname;
    this.searchBackend = options.searchBackend ?? duckDuckGoHtmlSearchBackend;
    this.searchTimeoutMs = options.searchTimeoutMs ?? 15_000;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 15_000;
    this.maxBufferBytes = options.maxBufferBytes ?? 5 * 1024 * 1024;
    this.userAgent =
      options.userAgent ?? "Rakazo/0.1 (+https://github.com/elie222/rakazo; web tools)";
  }

  describe() {
    return {
      id: "keyless-http",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: {
        search: true,
        fetch: true,
        keyless: true,
        native: false,
        readability: true,
      },
    };
  }

  async search(request: WebSearchRequest, context: AdapterContext): Promise<WebSearchHit[]> {
    const query = request.query.trim();
    if (!query) throw new Error("query is required");
    const maxResults = clampMaxResults(request.maxResults);
    const searchUrl = new URL(this.searchBackend.endpoint);
    searchUrl.searchParams.set("q", query);
    const { body, status } = await fetchSafeWebText(searchUrl.href, {
      fetch: this.fetchImpl,
      resolveHostname: this.resolveHostname,
      timeoutMs: this.searchTimeoutMs,
      maxBytes: 1024 * 1024,
      userAgent: this.userAgent,
      signal: request.signal ?? context.signal,
    });
    if (status !== 200) throw new WebProviderBusyError(SEARCH_UNAVAILABLE);
    return this.searchBackend.parse(body, maxResults);
  }

  async fetch(request: WebFetchRequest, context: AdapterContext): Promise<WebFetchResult> {
    const maxChars = clampMaxChars(request.maxChars);
    const offset = clampOffset(request.offset);
    const response = await fetchSafeWebBytes(request.url, {
      fetch: this.fetchImpl,
      resolveHostname: this.resolveHostname,
      timeoutMs: this.fetchTimeoutMs,
      maxBytes: this.maxBufferBytes,
      userAgent: this.userAgent,
      signal: request.signal ?? context.signal,
    });
    const { url, contentType } = response;
    // The bytes decide, not the label: servers often send pictures as octet-stream.
    if (isToolImage(response.body))
      return { url, title: "", text: "", truncated: false, image: response.body };
    const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    if (mediaType.startsWith("image/") && mediaType !== "image/svg+xml")
      throw new Error(`${url} is an image in a format that cannot be read (${mediaType}).`);
    if (isPdf(response.body)) throw new Error(`${url} is a PDF, which cannot be read as text.`);
    const body = decodeWebText(response.body, contentType);
    if (!body.trim()) throw new Error(`Failed to fetch content from ${url}`);
    const feed = /[/+]xml$/.test(mediaType) ? await readFeed(body) : undefined;
    // Other XML is data, but XHTML is a page, and SVG is read as one for the words it draws.
    const asWritten =
      AS_WRITTEN_TYPES.has(mediaType) ||
      AS_WRITTEN_NAMES.test(mediaType) ||
      /^(?:application|text)\/xml$/.test(mediaType);
    const extracted =
      feed ??
      (asWritten ? { title: "Untitled", text: body } : await extractReadableText(body, url));
    return {
      url,
      ...extracted,
      ...pageWindow(extracted.text.slice(offset), maxChars, offset),
    };
  }
}

export async function parseDuckDuckGoResults(
  html: string,
  maxResults: number,
): Promise<WebSearchHit[]> {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM(html, { url: DEFAULT_SEARCH_ENDPOINT });
  const document = dom.window.document;
  const results: WebSearchHit[] = [];

  for (const node of Array.from(document.querySelectorAll(".result:not(.result--ad)"))) {
    const link = node.querySelector("a.result__a");
    if (!link) continue;
    const title = normalizeWhitespace(link.textContent ?? "");
    let url: string;
    try {
      url = unwrapDuckDuckGoUrl(link.getAttribute("href") ?? "");
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      url = parsed.href;
    } catch {
      continue;
    }
    const snippet = normalizeWhitespace(node.querySelector(".result__snippet")?.textContent ?? "");
    if (title && url) results.push({ title, url, snippet });
    if (results.length >= maxResults) break;
  }
  if (
    results.length === 0 &&
    document.querySelector('form#challenge-form, form[action*="/anomaly.js"]')
  ) {
    throw new WebProviderBusyError(SEARCH_UNAVAILABLE);
  }
  return results;
}

function unwrapDuckDuckGoUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, DEFAULT_SEARCH_ENDPOINT);
    const target = parsed.searchParams.get("uddg");
    if (target) return target;
    return parsed.href;
  } catch {
    return rawUrl;
  }
}

// Readability runs synchronously and slows sharply on element-heavy pages (tens of seconds past
// tens of thousands of elements), freezing the server. Bigger pages take the linear fallback.
const MAX_READABILITY_ELEMENTS = 10_000;

export async function extractReadableText(
  html: string,
  url: string,
): Promise<Pick<WebFetchResult, "title" | "text" | "previewImageUrl">> {
  const { JSDOM } = await import("jsdom");
  try {
    const { document } = new JSDOM(html, { url }).window;
    // Readability removes the page metadata, including the listing's preview photo.
    const image = document.head
      .querySelector('meta[property="og:image"]')
      ?.getAttribute("content")
      ?.trim();
    const preview = image && URL.canParse(image, url) && productPhotoUrl(new URL(image, url).href);
    const article = new Readability(document, {
      maxElemsToParse: MAX_READABILITY_ELEMENTS,
      serializer: (node) => node as Element,
    }).parse();
    const page =
      article?.content && article.textContent
        ? { title: article.title?.trim() || "Untitled", text: articleText(article.content) }
        : stripHtmlFallback(html);
    return preview && preview.length <= 2_048 ? { ...page, previewImageUrl: preview } : page;
  } catch {
    return stripHtmlFallback(html);
  }
}

const XHTML = "http://www.w3.org/1999/xhtml";
const FEED_ROOTS = new Set(["rss", "feed", "RDF"]);
/** RSS fields that hold HTML. Atom names the format in an attribute, plain text when it is absent. */
const RSS_HTML_FIELDS = new Set(["description", "encoded"]);

/**
 * An RSS or Atom feed with each field on its own line, or undefined for other XML. As a web page
 * it would lose its CDATA text, which HTML takes for comments, and all but one long entry. Each
 * field is read alone, so broken HTML in one cannot swallow the next.
 */
async function readFeed(xml: string): Promise<{ title: string; text: string } | undefined> {
  // An entity defined by the document can expand far past the download limit.
  if (xml.includes("<!ENTITY")) return undefined;
  const { JSDOM } = await import("jsdom");
  let feed: Element;
  try {
    feed = new JSDOM(xml.trimStart(), { contentType: "text/xml" }).window.document.documentElement;
  } catch {
    // Not well-formed XML.
    return undefined;
  }
  if (!FEED_ROOTS.has(feed.localName)) return undefined;
  const isAtom = feed.localName === "feed";
  const { document } = new JSDOM("").window;
  const htmlText = (html: Element) => {
    for (const element of html.querySelectorAll("script, style")) element.remove();
    return articleText(html);
  };
  // The limit a page has, here shared by all fields. Past it a field only loses its tags.
  let elementsLeft = MAX_READABILITY_ELEMENTS;
  const fieldText = (field: Element) => {
    const value = field.textContent?.trim();
    if (!value) return field.localName === "link" ? field.getAttribute("href") : null;
    if (field.firstElementChild) {
      elementsLeft -= field.querySelectorAll("*").length;
      return elementsLeft < 0 ? normalizeWhitespace(value) : htmlText(field);
    }
    const type = field.getAttribute("type");
    const isHtml = type
      ? /^(text\/)?html$/i.test(type)
      : !isAtom && RSS_HTML_FIELDS.has(field.localName);
    // RSS says nothing about entities in plain text, and many feeds escape them twice.
    if (!isHtml) return normalizeWhitespace(isAtom ? value : decodeHtmlEntities(value));
    elementsLeft -= value.split("<").length - 1;
    if (elementsLeft < 0) return stripHtmlFallback(value).text;
    const html = document.createElement("div");
    html.innerHTML = value;
    return htmlText(html);
  };
  let title: string | undefined;
  const lines: string[] = [];
  const unread = [feed];
  for (let element = unread.pop(); element; element = unread.pop()) {
    if (element.localName === "item" || element.localName === "entry") lines.push("");
    // Atom may hold XHTML as elements. They belong to the field around them, so nothing is read twice.
    const child = element.firstElementChild;
    if (child && child.namespaceURI !== XHTML) {
      for (const inner of [...element.children].reverse()) unread.push(inner);
      continue;
    }
    const text = fieldText(element);
    if (!text) continue;
    if (element.localName === "title") title ??= text;
    lines.push(text);
  }
  return { title: title ?? "Untitled", text: normalizeArticleText(lines.join("\n")) };
}

const ARTICLE_BLOCKS =
  "p, div, section, article, h1, h2, h3, h4, h5, h6, ul, ol, dl, dt, dd, table, caption, pre, blockquote, figure, figcaption, hr";

/** Article text with blocks, list items and table rows on their own lines, and link addresses kept. */
function articleText(article: Element): string {
  for (const link of article.querySelectorAll("a[href]")) {
    const address = unseenLinkAddress(link);
    if (address && link.textContent?.trim()) link.append(` (${address})`);
  }
  for (const element of article.querySelectorAll("br")) element.replaceWith("\n");
  for (const block of article.querySelectorAll(ARTICLE_BLOCKS)) {
    block.before("\n");
    block.after("\n");
  }
  for (const item of article.querySelectorAll("li")) {
    const first = item.firstChild;
    if (first?.nodeName === "#text") first.textContent = (first.textContent ?? "").trimStart();
    item.before("\n- ");
  }
  for (const row of article.querySelectorAll("tr")) {
    // A row holding a table or code is page layout: its lines must survive.
    if (row.querySelector("table, pre")) {
      for (const cell of row.children) cell.append("\n");
    } else {
      row.textContent = Array.from(row.children, (cell) =>
        normalizeWhitespace(cell.textContent ?? ""),
      ).join(" | ");
    }
    row.after("\n");
  }
  return normalizeArticleText(article.textContent ?? "");
}

/** A link's web address, unless its text already is that address. */
function unseenLinkAddress(link: Element): string | undefined {
  const href = link.getAttribute("href")?.trim();
  return href && /^https?:\/\//i.test(href) && link.textContent?.trim() !== href ? href : undefined;
}

/** Read text for older message keys, the inbox body, and the delivery prompt. */
export async function htmlTextWithOmissions(
  html: string,
  omitSelector: string,
): Promise<{ originalText: string; text: string; filteredText: string }> {
  const { JSDOM } = await import("jsdom");
  // JSDOM runs no scripts and loads nothing unless asked to.
  const { document, HTMLElement, SVGElement } = new JSDOM(html).window;
  for (const element of document.querySelectorAll("head, script, style, template")) {
    element.remove();
  }
  for (const element of document.querySelectorAll("br")) element.replaceWith("\n");
  for (const element of document.querySelectorAll("p, div, li, tr, h1, h2, h3, h4, h5, h6")) {
    element.append("\n");
  }
  const originalText = normalizeArticleText(document.body?.textContent ?? "");
  for (const element of document.querySelectorAll("[hidden], [style]")) {
    if (!(element instanceof HTMLElement || element instanceof SVGElement)) continue;
    const { display, visibility, fontSize } = element.style;
    if (
      element.hasAttribute("hidden") ||
      display === "none" ||
      visibility === "hidden" ||
      Number.parseFloat(fontSize) === 0
    ) {
      element.remove();
    }
  }
  for (const element of document.querySelectorAll("blockquote, hr")) element.append("\n");
  for (const element of document.querySelectorAll("td, th")) element.append("\t");
  for (const link of document.querySelectorAll("a[href]")) {
    const address = unseenLinkAddress(link);
    if (address) link.append(` (${address})`);
  }
  const text = normalizeArticleText(document.body?.textContent ?? "");
  const omitted = document.querySelectorAll(omitSelector);
  if (!omitted.length) return { originalText, text, filteredText: text };
  for (const element of omitted) element.remove();
  return {
    originalText,
    text,
    filteredText: normalizeArticleText(document.body?.textContent ?? ""),
  };
}

// These scans give the same result as the obvious regexes (/<title[^>]*>([\s\S]*?)<\/title>/i,
// /<script[^>]*>[\s\S]*?<\/script>/gi, /<[^>]+>/g), which backtrack quadratically on unclosed tags.
function stripHtmlFallback(html: string): { title: string; text: string } {
  const titleOpen = forwardSearch(html, "<title")(0);
  const titleEnd = titleOpen === -1 ? -1 : html.indexOf(">", titleOpen);
  const titleClose = titleEnd === -1 ? -1 : forwardSearch(html, "</title>")(titleEnd + 1);
  const title = titleClose === -1 ? "" : html.slice(titleEnd + 1, titleClose);
  const text = stripTags(removeElements(removeElements(html, "script"), "style"));
  // Entities decode after the tags are gone, so an escaped "&lt;b&gt;" stays text.
  return {
    title: normalizeWhitespace(decodeHtmlEntities(title)) || "Untitled",
    text: normalizeArticleText(decodeHtmlEntities(text)),
  };
}

/** A page's text with each run between tags on its own line. Linear, so it can run unattended. */
export function htmlTextLines(html: string): string {
  const markup = removeElements(removeElements(html, "script"), "style");
  return stripTags(normalizeWhitespace(markup), "\n")
    .split("\n")
    .map((line) => normalizeWhitespace(decodeHtmlEntities(line)))
    .filter(Boolean)
    .join("\n");
}

/** Finds a case-insensitive literal at or after `from`; calls must not move backwards. */
function forwardSearch(text: string, literal: string): (from: number) => number {
  const pattern = new RegExp(literal, "gi");
  let found = -2;
  return (from) => {
    if (found === -1 || found >= from) return found;
    pattern.lastIndex = from;
    found = pattern.exec(text)?.index ?? -1;
    return found;
  };
}

function removeElements(html: string, name: string): string {
  const open = forwardSearch(html, `<${name}`);
  const end = forwardSearch(html, ">");
  const close = forwardSearch(html, `</${name}>`);
  let kept = "";
  let position = 0;
  for (;;) {
    const start = open(position);
    const startEnd = start === -1 ? -1 : end(start);
    const finish = startEnd === -1 ? -1 : close(startEnd + 1);
    // A later opener cannot find a closer this one missed.
    if (finish === -1) break;
    kept += html.slice(position, start);
    position = finish + name.length + 3;
  }
  return kept + html.slice(position);
}

function stripTags(html: string, gap = " "): string {
  let text = "";
  let position = 0;
  for (;;) {
    const start = html.indexOf("<", position);
    const end = start === -1 ? -1 : html.indexOf(">", start + 1);
    if (end === -1) break;
    // "<>" is text, not an empty tag.
    text += end === start + 1 ? html.slice(position, end) : html.slice(position, start) + gap;
    position = end === start + 1 ? end : end + 1;
  }
  return text + html.slice(position);
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function normalizeArticleText(text: string): string {
  // Collapse runs before trimming line ends: /[ \t]+\n/ rescans long runs quadratically.
  return text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
