import { httpUrl } from "@rakazo/contracts";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { chatGfm } from "./chat-gfm.js";
import type { PlainTextPart } from "./links.js";
import { plainTextLinkParts } from "./links.js";

export { chatGfm } from "./chat-gfm.js";
export {
  linkifyExplicitUrls,
  normalizeMarkdownUrl,
  plainTextLinkParts,
  protocolPattern,
  sanitizeMarkdownUrl,
  urlLinkParts,
} from "./links.js";

export const chatParser = unified().use(remarkParse).use(chatGfm);

const NON_ASCII = /[\u0080-\uffff]/;
const URL_WITH_NEIGHBORS = /[\u0080-\uffff]?https?:\/\/[^ \t\r\n<>]*/gi;

/**
 * Bare web links next to non-ASCII text, as `<link>`. The native Markdown parsers do not end a link
 * where chatParser does: the mobile one leaves it as plain text, the macOS one runs to the next space.
 */
export function wrapBareLinks(markdown: string): string {
  if (!markdown.match(URL_WITH_NEIGHBORS)?.some((url) => NON_ASCII.test(url))) return markdown;
  let result = "";
  let offset = 0;
  type Tree = ReturnType<typeof chatParser.parse>;
  function visit(node: Tree | Tree["children"][number]) {
    if (node.type === "link") {
      const start = node.position?.start.offset ?? 0;
      const end = node.position?.end.offset ?? 0;
      const source = markdown.slice(start, end);
      if (!/^https?:/i.test(source) || source.includes(">")) return;
      const rest = /^[!-;=-~]*/.exec(markdown.slice(end))?.[0].length ?? 0;
      const touching = markdown.slice(Math.max(start - 1, 0), end + rest + 1);
      if (NON_ASCII.test(touching)) {
        result += `${markdown.slice(offset, start)}<${source}>`;
        offset = end;
      }
    } else if ("children" in node) for (const child of node.children) visit(child);
  }
  visit(chatParser.parse(markdown));
  return result + markdown.slice(offset);
}

type Style = {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  literal?: boolean;
  quote?: boolean;
};
export type UserPart = PlainTextPart & Style;

// Keep the source between recognized spans. In particular, Markdown must not swallow
// blank lines, HTML, image descriptions, horizontal rules or link definitions in chat.
export function userMarkdown(text: string): UserPart[] | undefined {
  if (!/[*_~`]|\]\(|^ {0,3}(?:#{1,6}|>|[-+])\s/m.test(text)) return;
  const parts: UserPart[] = [];
  let formatted = false;
  function prose(value: string, style: Style) {
    if (!value) return;
    if (style.quote) value = value.replace(/\n {0,3}> ?/g, "\n│ ");
    for (const part of plainTextLinkParts(value)) parts.push({ ...part, ...style });
  }

  type Tree = ReturnType<typeof chatParser.parse>;
  function visit(node: Tree | Tree["children"][number], start: number, end: number, style: Style) {
    const source = text.slice(start, end);
    if (node.type === "code") {
      const fence = /^(`{3,}|~{3,})/.exec(source)?.[1];
      const closing = source.slice(source.lastIndexOf("\n") + 1).trim();
      if (!fence || !source.includes("\n") || !closing.startsWith(fence) || !node.value) {
        prose(source, style);
        return;
      }
    }
    if (node.type === "inlineCode" || node.type === "code") {
      parts.push({ type: "text", value: node.value, code: true });
      formatted = true;
      return;
    }
    if (node.type === "link" && !source.startsWith("[")) {
      const value = source.startsWith("<") ? source.slice(1, -1) : source;
      if (/^https?:\/\//i.test(value) || node.url === `mailto:${value}`) {
        parts.push({ type: "link", value, href: node.url, ...style });
        return;
      }
    }
    if (node.type === "link" && source.startsWith("[") && node.children.length === 1) {
      const label = node.children[0];
      const url = httpUrl(node.url);
      if (url && label?.type === "text" && label.value.trim()) {
        parts.push({
          type: "link",
          value: `${label.value} (\u2068${url.host}\u2069)`,
          href: url.href,
          ...style,
        });
        formatted = true;
        return;
      }
    }
    if (!("children" in node) || node.type === "link" || node.type === "linkReference") {
      prose(source, style);
      return;
    }
    const first = node.children[0]?.position?.start.offset;
    const last = node.children.at(-1)?.position?.end.offset;
    if (first !== undefined && last !== undefined) {
      if (node.type === "strong" || (node.type === "heading" && source.startsWith("#"))) {
        style = { ...style, bold: true };
        start = first;
        end = last;
        formatted = true;
      } else if (node.type === "emphasis" || (node.type === "delete" && source.startsWith("~~"))) {
        style = node.type === "emphasis" ? { ...style, italic: true } : { ...style, strike: true };
        start = first;
        end = last;
        formatted = true;
      } else if (node.type === "blockquote" && /^>\s/.test(source)) {
        parts.push({ type: "text", value: "│ " });
        style = { ...style, italic: true, quote: true };
        start = first;
        formatted = true;
      } else if (node.type === "listItem" && /^[-+*]\s/.test(source) && node.checked == null) {
        parts.push({ type: "text", value: "• " });
        start = first;
        formatted = true;
      }
    }
    for (const child of node.children) {
      const from = child.position?.start.offset;
      const to = child.position?.end.offset;
      if (from === undefined || to === undefined) continue;
      prose(text.slice(start, from), style);
      visit(child, from, to, style);
      start = to;
    }
    prose(text.slice(start, end), style);
  }
  try {
    visit(chatParser.parse(text), 0, text.length, {});
    return formatted ? parts : undefined;
  } catch {
    return;
  }
}
