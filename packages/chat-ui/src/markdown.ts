/// <reference path="./linkify-it.d.ts" />

import type { MessageBlock } from "@rakazo/contracts";
import { httpUrl } from "@rakazo/contracts";
import { urlSite } from "@rakazo/core/egress";
import LinkifyIt from "linkify-it";
import type { ReactNode } from "react";
import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";

import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

export type ChatMarkdownProps = {
  children: string;
  streaming?: boolean;
  /** Draws a mention link from `withMentions`; returning nothing leaves its plain name. */
  renderMention?: (id: string, name: string) => ReactNode;
  /** Opens a page linked as `[title](page:<pageId>)`; without it the title stays plain text. */
  onOpenPage?: (pageId: string) => void;
};

const PAGE_URL_PATTERN = /^page:([A-Za-z0-9_-]{1,64})$/;

/** The page id of a `page:<pageId>` link, if this href is one. */
export function markdownPageId(href: string | undefined): string | undefined {
  return href ? PAGE_URL_PATTERN.exec(href)?.[1] : undefined;
}

const MENTION_URL_PREFIX = "rakazo-mention:";
// Ends a mention the renderer put in front of text that doesn't name the bot. An encoded id
// never holds a `#`, so the mark can't be part of one.
const ADDED_MENTION_MARK = "#added";

/** Whether a mention link was put in front of the text, so its name isn't part of the message. */
export function markdownMentionAdded(href: string | undefined): boolean {
  return Boolean(href?.startsWith(MENTION_URL_PREFIX) && href.endsWith(ADDED_MENTION_MARK));
}

/** The id of a mention link, if this href is one. */
export function markdownMentionId(href: string | undefined): string | undefined {
  if (!href?.startsWith(MENTION_URL_PREFIX)) return undefined;
  const id = href.slice(MENTION_URL_PREFIX.length);
  try {
    return (
      decodeURIComponent(
        id.endsWith(ADDED_MENTION_MARK) ? id.slice(0, -ADDED_MENTION_MARK.length) : id,
      ) || undefined
    );
  } catch {
    return undefined;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const mentionParser = unified().use(remarkParse).use(remarkGfm);

type MentionParser = Pick<typeof mentionParser, "parse">;

type MentionTrees = Map<string, ReturnType<typeof mentionParser.parse> | null>;

const literalNodes = new Set(["code", "inlineCode", "math", "inlineMath"]);

function rewriteProse(
  text: string,
  rewrite: (part: string) => string,
  trees: MentionTrees,
  parser: MentionParser,
  skipLinks = false,
) {
  if (trees.get(text) === null) return text;
  try {
    const tree = trees.get(text) ?? parser.parse(text);
    trees.set(text, tree);
    let result = "";
    let offset = 0;
    function visit(node: typeof tree | (typeof tree.children)[number]) {
      if (
        node.type === "link" ||
        literalNodes.has(node.type) ||
        (skipLinks &&
          ["link", "image", "linkReference", "imageReference", "definition"].includes(node.type))
      ) {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (start !== undefined && end !== undefined) {
          const source = text.slice(start, end);
          result +=
            rewrite(text.slice(offset, start)) +
            (!skipLinks &&
            node.type === "link" &&
            node.url.toLowerCase().startsWith(MENTION_URL_PREFIX)
              ? rewrite(source)
              : source);
          offset = end;
        }
        return;
      }
      if ("children" in node) for (const child of node.children) visit(child);
    }
    visit(tree);
    return result + rewrite(text.slice(offset));
  } catch {
    trees.set(text, null);
    return text;
  }
}
const MODEL_MENTION_LINK = /\[([^\]\n]*)\]\(\s*<?rakazo-mention:[^)\n]*\)/gi;
const OPENS_WITH_BLOCK = /^\s*(#|>|\||```|~~~|[$]{2,}|\\\[|[-*+]\s|\d+[.)]\s)/;

function mentionMarkdown(name: string, id: string) {
  return `[${name.replace(/[\\[\]*_`<>]/g, "\\$&")}](${MENTION_URL_PREFIX}${encodeURIComponent(id)})`;
}

/** Link explicit tags only in prose, leaving existing links, images and code intact. */
export function linkBotTags(
  text: string,
  tag: (prose: string, link: typeof mentionMarkdown) => string,
): string {
  let tree: ReturnType<typeof mentionParser.parse>;
  try {
    tree = mentionParser.parse(text);
  } catch {
    return text;
  }
  let result = "";
  let offset = 0;
  function visit(node: typeof tree | (typeof tree.children)[number]) {
    if (node.type === "link" || node.type === "linkReference") return;
    if ("children" in node) {
      for (const child of node.children) visit(child);
      return;
    }
    if (node.type !== "text" || !node.value.includes("@")) return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    // Keep formatting outside the match and preserve Markdown escapes in the source.
    result += text.slice(offset, start);
    const parts = text.slice(start, end).split(/(\\[\\@])/);
    for (const [i, part] of parts.entries()) {
      result += i % 2 === 0 && part.includes("@") ? tag(part, mentionMarkdown) : part;
    }
    offset = end;
  }
  visit(tree);
  return result + text.slice(offset);
}

function linkFirstName(
  text: string,
  name: string,
  link: string,
  trees: MentionTrees,
  parser: MentionParser,
): string | undefined {
  const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, "u");
  if (!pattern.test(text)) return undefined;
  let placed = false;
  const result = rewriteProse(
    text,
    (part) => {
      if (placed) return part;
      return part.replace(pattern, (_match, prefix: string) => {
        placed = true;
        return `${prefix}${link}`;
      });
    },
    trees,
    parser,
    true,
  );
  return placed ? result : undefined;
}

/**
 * Markdown texts of one message naming each entry once as a mention link: at its first
 * appearance across the texts, or at the start of the first text when none names it.
 */
export function withMentions(
  texts: readonly string[],
  mentions: readonly { id: string; name: string }[],
  parser: MentionParser = mentionParser,
): string[] {
  const trees: MentionTrees = new Map();
  // Only links placed here draw as mentions; ones already in the text keep just their name.
  const result = texts.map((text) =>
    rewriteProse(text, (part) => part.replace(MODEL_MENTION_LINK, "$1"), trees, parser),
  );
  if (result.length === 0) return result;
  for (const mention of mentions) {
    const name = mention.name.trim();
    if (!name) continue;
    const link = mentionMarkdown(name, mention.id);
    const placed = result.some((text, index) => {
      const linked = linkFirstName(text, name, link, trees, parser);
      if (linked !== undefined) result[index] = linked;
      return linked !== undefined;
    });
    if (placed) continue;
    const firstIndex = result.findIndex((text) => trees.get(text) !== null);
    if (firstIndex === -1) continue;
    const first = result[firstIndex]!;
    const added = `${link.slice(0, -1)}${ADDED_MENTION_MARK})`;
    result[firstIndex] = OPENS_WITH_BLOCK.test(first)
      ? `${added}\n\n${first}`
      : `${added} ${first}`;
  }
  return result;
}

/** Message blocks whose prose names each entry once as a mention link. Tool activity is left alone. */
export function withBlockMentions(
  blocks: readonly MessageBlock[],
  mentions: readonly { id: string; name: string }[],
  parser?: MentionParser,
): MessageBlock[] {
  const prose = blocks.flatMap((block, index) =>
    block.kind === "text" || (block.kind === "progress" && !block.activity) ? [index] : [],
  );
  const texts = withMentions(
    prose.map((index) => (blocks[index] as { text: string }).text),
    mentions,
    parser,
  );
  return blocks.map((block, index) => {
    const prosePosition = prose.indexOf(index);
    return prosePosition === -1
      ? block
      : ({ ...block, text: texts[prosePosition] } as MessageBlock);
  });
}

type LinkifyRules = {
  set(options: { fuzzyLink: boolean }): unknown;
  add(schema: string, definition: null): unknown;
};

type LinkifyParser = {
  set(options: { linkify: boolean }): unknown;
  linkify: LinkifyRules;
};

type ExplicitLinkMatch = {
  index: number;
  lastIndex: number;
  url: string;
};

type ExplicitLinkify = LinkifyRules & {
  match(text: string): ExplicitLinkMatch[] | null;
};

function applyExplicitLinkRules(linkify: LinkifyRules) {
  linkify.set({ fuzzyLink: false });
  linkify.add("ftp:", null);
  linkify.add("//", null);
}

/**
 * Turn bare http(s) URLs and email addresses into links, as the web renderer's GFM autolinks
 * do. Bare domains stay text: fuzzy matching would also link file names like setup.py or
 * notes.md. ftp: and protocol-relative URLs stay text because sanitizeMarkdownUrl would not
 * open them.
 */
export function linkifyExplicitUrls<T extends LinkifyParser>(parser: T): T {
  parser.set({ linkify: true });
  applyExplicitLinkRules(parser.linkify);
  return parser;
}

const plainTextLinkify: ExplicitLinkify = new LinkifyIt();
applyExplicitLinkRules(plainTextLinkify);

const protocolPattern = /^([a-z][a-z\d+.-]*):/i;
const safeProtocols = new Set(["http", "https", "mailto", "tel"]);

export type PlainTextPart =
  | { type: "text"; value: string }
  | { type: "link"; value: string; href: string }
  | { type: "page"; value: string; pageId: string };

// The link pageReply puts before a sent reply: `[title](page:<pageId>)`, title brackets escaped.
// The bound fits any escaped title and keeps unclosed brackets from rescanning the message.
const PLAIN_PAGE_LINK = /\[((?:\\[\\[\]]|[^\\[\]\n]){0,400})\]\(page:([A-Za-z0-9_-]{1,64})\)/g;

function appendPlainText(parts: PlainTextPart[], value: string) {
  if (!value) return;
  const previous = parts.at(-1);
  if (previous?.type === "text") {
    previous.value += value;
    return;
  }
  parts.push({ type: "text", value });
}

/**
 * User bubbles stay plain text: markdown remains characters, except a page link, which opens the
 * page as it does in bot messages. Links use the bot messages' autolinker, so a balanced
 * parenthesis stays inside the URL and one wrapping the prose does not.
 */
export function plainTextLinkParts(text: string): PlainTextPart[] {
  const parts: PlainTextPart[] = [];
  let cursor = 0;
  for (const match of text.matchAll(PLAIN_PAGE_LINK)) {
    if (match.index > cursor) parts.push(...urlLinkParts(text.slice(cursor, match.index)));
    const value = match[1]!.replace(/\\([\\[\]])/g, "$1");
    parts.push({ type: "page", value, pageId: match[2]! });
    cursor = match.index + match[0].length;
  }
  if (cursor === 0) return urlLinkParts(text);
  if (cursor < text.length) parts.push(...urlLinkParts(text.slice(cursor)));
  return parts;
}

function urlLinkParts(text: string): PlainTextPart[] {
  const matches = plainTextLinkify.match(text);
  if (!matches || matches.length === 0) return [{ type: "text", value: text }];

  const parts: PlainTextPart[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.index < cursor || match.lastIndex <= match.index) continue;
    const value = text.slice(match.index, match.lastIndex);
    const href = sanitizeMarkdownUrl(match.url);
    appendPlainText(parts, text.slice(cursor, match.index));
    if (!href) {
      appendPlainText(parts, value);
      cursor = match.lastIndex;
      continue;
    }
    parts.push({ type: "link", value, href });
    cursor = match.lastIndex;
  }

  appendPlainText(parts, text.slice(cursor));
  return parts.length > 0 ? parts : [{ type: "text", value: text }];
}

function normalizeMarkdownUrl(url: string) {
  return url.replace(/[\t\n\r]/g, "").trim();
}

export function sanitizeMarkdownUrl(url: string, allowRelative = false): string | undefined {
  const value = normalizeMarkdownUrl(url);
  const protocol = value.match(protocolPattern)?.[1]?.toLowerCase();

  if (protocol) return safeProtocols.has(protocol) ? value : undefined;
  if (
    allowRelative &&
    ((value.startsWith("/") && !/^\/[/\\]/.test(value)) ||
      value.startsWith("./") ||
      value.startsWith("../") ||
      value.startsWith("#"))
  ) {
    return value;
  }
  return undefined;
}

const httpUrlProtocols = new Set(["http:", "https:"]);

function markdownLinkBase(appOrigin?: string | null) {
  if (!appOrigin) return undefined;
  try {
    return new URL(appOrigin).origin;
  } catch {
    return undefined;
  }
}

function externalMarkdownLink(url: string, appOrigin?: string | null): URL | undefined {
  const value = normalizeMarkdownUrl(url);
  if (!protocolPattern.test(value) && !/^[/\\]{2}/.test(value)) return undefined;
  const base = markdownLinkBase(appOrigin);
  try {
    const parsed = new URL(value, base ?? "https://app.invalid");
    if (!httpUrlProtocols.has(parsed.protocol)) return undefined;
    if (parsed.origin === base) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function markdownLinkRequiresConfirmation(url: string, appOrigin?: string | null): boolean {
  return externalMarkdownLink(url, appOrigin) !== undefined;
}

/**
 * The site "Always open" trusts for a link: its registrable domain, so every subdomain is
 * included, while each tenant of a shared host stays its own site. The server stores the same.
 */
export function markdownLinkSite(url: string): string | undefined {
  return urlSite(url);
}

/** Sites a reader opens without the prompt, or "all" once they turned the prompt off. */
export type TrustedLinkSites = readonly string[] | "all";

/** Whether a link shows the external-link prompt: it leaves the app to a site not trusted. */
export function markdownLinkNeedsPrompt(
  url: string,
  appOrigin?: string | null,
  trustedSites: TrustedLinkSites = [],
): boolean {
  const destination = externalMarkdownLink(url, appOrigin);
  if (!destination || trustedSites === "all") return false;
  const site = markdownLinkSite(destination.href);
  return !site || !trustedSites.includes(site);
}

export type MarkdownLinkDisplayParts = {
  before: string;
  host: string;
  after: string;
};

export function markdownLinkDisplayParts(url: string): MarkdownLinkDisplayParts | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (!httpUrlProtocols.has(parsed.protocol)) return undefined;
  const href = parsed.href;
  const authorityAt = href.indexOf("//") + 2;
  const userinfoLength =
    parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}@`.length
      : 0;
  const hostAt = authorityAt + userinfoLength;
  return {
    before: href.slice(0, hostAt),
    host: parsed.host,
    after: href.slice(hostAt + parsed.host.length),
  };
}

const imageLinkProtocols = new Set(["http", "https"]);

export function sanitizeMarkdownImageUrl(url: string): string | undefined {
  const href = sanitizeMarkdownUrl(url);
  if (!href) return undefined;
  const protocol = href.match(protocolPattern)?.[1]?.toLowerCase();
  return protocol && imageLinkProtocols.has(protocol) ? href : undefined;
}

const inlineImagePattern = /^data:image\/(?:png|gif|jpe?g|webp);base64,[a-z\d+/=]+$/i;
const MAX_INLINE_IMAGE_URL_LENGTH = 1024 * 1024;

/** Embedded raster images need no network request, so the web image setting does not apply. */
export function inlineMarkdownImageSrc(url: string): string | undefined {
  const value = url.trim();
  return value.length <= MAX_INLINE_IMAGE_URL_LENGTH && inlineImagePattern.test(value)
    ? value
    : undefined;
}

/** A markdown image that may load on request, with the host its placeholder names. */
export function remoteMarkdownImage(url: string): { href: string; host: string } | undefined {
  const href = sanitizeMarkdownImageUrl(url);
  if (!href) return undefined;
  try {
    return { href, host: new URL(href).host };
  } catch {
    return undefined;
  }
}

/** Whether remote markdown images load without a tap. Apps provide the reader's device setting. */
export const RemoteImagesContext = createContext(false);

// Images the reader chose to load stay loaded for the session, even after a bubble remounts.
const loadedRemoteImages = new Set<string>();

export function remoteImageLoaded(href: string): boolean {
  return loadedRemoteImages.has(href);
}

/** The current URL only. A link that cannot open stays text, so its image is not requested. */
export function remoteImageRenders(
  href: string,
  loadRemote: boolean,
  rejectedLink: boolean,
): boolean {
  return !rejectedLink && (loadRemote || remoteImageLoaded(href));
}

export function markRemoteImageLoaded(href: string): void {
  loadedRemoteImages.add(href);
}

/** The origin a link's site icon is looked up by, or undefined for links that get no icon. */
export function linkFaviconOrigin(href: string): string | undefined {
  return httpUrl(href)?.origin;
}

/**
 * Where link icons come from. Apps load them through the Rakazo API, which fetches and caches
 * them, so a device never contacts the linked site or an icon service. `globe` is the native
 * fallback glyph; web draws its own.
 */
export type LinkFavicons = {
  /** Cache scope for the API serving these answers. */
  endpoint?: string;
  /** `retry` means the server was too busy to look, not that the site has no icon. */
  load(origin: string): Promise<{ icon: string | null; retry?: boolean }>;
  globe?: ReactNode;
};

export const LinkFaviconsContext = createContext<LinkFavicons | null>(null);

/** True while a reply streams: a half-written autolink host must not be looked up. */
export const LinkFaviconsPausedContext = createContext(false);

// One answer per API endpoint and origin for the session, shared by links on screen.
const linkFavicons = new Map<string, string | null>();
const pendingFavicons = new Set<string>();
// A failed lookup (an older server without the procedure, or no connection) is not asked again
// by every link that mounts, but is retried after a while so a brief outage does not last all day.
const FAILED_FAVICON_RETRY_MS = 5 * 60 * 1000;
const failedFavicons = new Map<string, number>();
// A busy server is asked again a few times, a little later, while the link stays on screen.
const BUSY_FAVICON_RETRY_MS = 10_000;
const BUSY_FAVICON_ATTEMPTS = 3;
const busyFaviconRetries = new Map<string, ReturnType<typeof setTimeout>>();
// How many links to each origin are on screen; a busy retry stops once none are.
const mountedFaviconLinks = new Map<string, number>();
const faviconListeners = new Set<() => void>();

function setLinkFavicon(origin: string, icon: string | null) {
  linkFavicons.set(origin, icon);
  for (const listener of faviconListeners) listener();
}

function subscribeLinkFavicons(listener: () => void) {
  faviconListeners.add(listener);
  return () => {
    faviconListeners.delete(listener);
  };
}

/** The origin stays pending across busy retries, so links that mount meanwhile do not ask too. */
function requestLinkFavicon(source: LinkFavicons, origin: string, key: string, attempt: number) {
  pendingFavicons.add(key);
  source.load(origin).then(
    (answer) => {
      const shown = mountedFaviconLinks.has(key);
      if (answer.retry && shown && attempt < BUSY_FAVICON_ATTEMPTS) {
        const retry = () => {
          busyFaviconRetries.delete(key);
          requestLinkFavicon(source, origin, key, attempt + 1);
        };
        busyFaviconRetries.set(key, setTimeout(retry, BUSY_FAVICON_RETRY_MS));
        return;
      }
      pendingFavicons.delete(key);
      // A busy answer for links no longer on screen is dropped; the next one to mount asks.
      if (answer.retry && shown) failedFavicons.set(key, Date.now());
      else if (!answer.retry) setLinkFavicon(key, answer.icon);
    },
    () => {
      pendingFavicons.delete(key);
      failedFavicons.set(key, Date.now());
    },
  );
}

function faviconKey(source: LinkFavicons | null, origin: string) {
  return JSON.stringify([source?.endpoint ?? "", origin]);
}

/** Counts a link to this origin as on screen until the returned release runs. */
function showFaviconLink(key: string) {
  mountedFaviconLinks.set(key, (mountedFaviconLinks.get(key) ?? 0) + 1);
  return () => {
    const left = (mountedFaviconLinks.get(key) ?? 1) - 1;
    if (left > 0) {
      mountedFaviconLinks.set(key, left);
      return;
    }
    mountedFaviconLinks.delete(key);
    const retry = busyFaviconRetries.get(key);
    if (retry === undefined) return;
    clearTimeout(retry);
    busyFaviconRetries.delete(key);
    pendingFavicons.delete(key);
  };
}

function askForFavicon(source: LinkFavicons, origin: string, key: string) {
  if (linkFavicons.has(key) || pendingFavicons.has(key)) return;
  if (Date.now() - (failedFavicons.get(key) ?? -Infinity) < FAILED_FAVICON_RETRY_MS) return;
  requestLinkFavicon(source, origin, key, 1);
}

/** The icon for a link once the API has one, and a way to drop an image that turns out unusable. */
export function useLinkFavicon(href: string): { icon: string | null; unusable: () => void } {
  const source = useContext(LinkFaviconsContext);
  const paused = useContext(LinkFaviconsPausedContext);
  const origin = linkFaviconOrigin(href);
  const key = faviconKey(source, origin ?? "");
  const snapshot = () => (origin ? (linkFavicons.get(key) ?? null) : null);
  const icon = useSyncExternalStore(subscribeLinkFavicons, snapshot, snapshot);
  useEffect(() => (origin ? showFaviconLink(key) : undefined), [key, origin]);
  useEffect(() => {
    if (source && !paused && origin) askForFavicon(source, origin, key);
  }, [source, paused, origin, key]);
  return {
    icon,
    unusable: () => {
      if (origin) setLinkFavicon(key, null);
    },
  };
}

/** The icons the API has for these links so far, by link. */
export function useLinkFavicons(hrefs: readonly string[]): ReadonlyMap<string, string> {
  const source = useContext(LinkFaviconsContext);
  const paused = useContext(LinkFaviconsPausedContext);
  const origins = [...new Set(hrefs.flatMap((href) => linkFaviconOrigin(href) ?? []))].sort();
  const originList = JSON.stringify(origins);
  // The joined icons are a string, so an unchanged answer keeps the same snapshot.
  const snapshot = () =>
    JSON.stringify(origins.map((origin) => linkFavicons.get(faviconKey(source, origin)) ?? null));
  const icons = useSyncExternalStore(subscribeLinkFavicons, snapshot, snapshot);
  useEffect(() => {
    const shown: string[] = JSON.parse(originList);
    const releases = shown.map((origin) => showFaviconLink(faviconKey(source, origin)));
    return () => {
      for (const release of releases) release();
    };
  }, [source, originList]);
  useEffect(() => {
    if (!source || paused) return;
    for (const origin of JSON.parse(originList) as string[]) {
      askForFavicon(source, origin, faviconKey(source, origin));
    }
  }, [source, paused, originList]);
  return useMemo(() => {
    const byOrigin = new Map<string, string>();
    (JSON.parse(icons) as (string | null)[]).forEach((icon, index) => {
      const origin = (JSON.parse(originList) as string[])[index];
      if (icon && origin) byOrigin.set(origin, icon);
    });
    const byHref = new Map<string, string>();
    for (const href of hrefs) {
      const icon = byOrigin.get(linkFaviconOrigin(href) ?? "");
      if (icon) byHref.set(href, icon);
    }
    return byHref;
  }, [icons, originList, hrefs]);
}

export function closeUnterminatedFence(markdown: string): string {
  let openFence: { marker: "`" | "~"; length: number } | undefined;

  for (const line of markdown.split(/\r\n|\r|\n/)) {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!match?.[1]) continue;

    const marker = match[1][0] as "`" | "~";
    if (!openFence) {
      if (marker === "`" && (match[2] ?? "").includes("`")) continue;
      openFence = { marker, length: match[1].length };
      continue;
    }

    if (
      marker === openFence.marker &&
      match[1].length >= openFence.length &&
      (match[2] ?? "").trim() === ""
    ) {
      openFence = undefined;
    }
  }

  return openFence ? `${markdown}\n${openFence.marker.repeat(openFence.length)}` : markdown;
}

/** Plain-text drafts wrap, but diagrams need fixed-width columns and horizontal scrolling. */
export function isProseFence(language: string, code: string): boolean {
  if (!["text", "txt", "plaintext"].includes(language.toLowerCase())) return false;

  let drawingLines = 0;
  for (const line of code.split("\n")) {
    if (/[\u2500-\u257f]|\+[-=]{2,}\+|\|.*\|/.test(line) && ++drawingLines === 2) return false;
  }
  return true;
}
