import { httpUrl } from "@rakazo/contracts";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

export type PlainTextPart =
  | { type: "text"; value: string }
  | { type: "link"; value: string; href: string }
  | { type: "page"; value: string; pageId: string };

export const chatParser = unified().use(remarkParse).use(remarkGfm);

const PAGE_URL_PATTERN = /^page:([A-Za-z0-9_-]{1,64})$/;

/** The page id of a `page:<pageId>` link, if this href is one. */
export function markdownPageId(href: string | undefined): string | undefined {
  return href ? PAGE_URL_PATTERN.exec(href)?.[1] : undefined;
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
export function userMarkdown(text: string, includePlainLinks = false): UserPart[] | undefined {
  if (
    !(includePlainLinks && /https?:\/\//i.test(text)) &&
    !/[*_~`]|\]\(|^ {0,3}(?:#{1,6}|>|[-+])\s/m.test(text)
  )
    return;
  const parts: UserPart[] = [];
  let formatted = false;
  function prose(value: string, style: Style) {
    if (!value) return;
    if (style.quote) value = value.replace(/\n {0,3}> ?/g, "\n│ ");
    parts.push({ type: "text", value, ...style });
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
    // GFM also links bare www domains. Keep the same explicit URL and email policy as plain chat.
    if (node.type === "link" && (/^https?:\/\//i.test(source) || node.url === `mailto:${source}`)) {
      parts.push({ type: "link", value: source, href: node.url, ...style });
      return;
    }
    if (node.type === "link" && source.startsWith("[") && node.children.length === 1) {
      const label = node.children[0];
      const pageId = markdownPageId(node.url);
      if (pageId && label?.type === "text") {
        parts.push({ type: "page", value: label.value, pageId, ...style });
        return;
      }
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
    return formatted || includePlainLinks ? parts : undefined;
  } catch {
    return;
  }
}
