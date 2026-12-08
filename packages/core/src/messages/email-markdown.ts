import type { ElementContent, Properties, Root, RootContent } from "hast";
import { toHtml } from "hast-util-to-html";
import { toText } from "hast-util-to-text";
import { toHast } from "mdast-util-to-hast";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

const markdownParser = unified().use(remarkParse).use(remarkGfm).use(remarkBreaks);

const LINK_PROTOCOL = /^(?:https?|mailto):/i;
const BORDER = "1px solid #d0d7de";
// Many mail clients drop <style>, so each element carries its own.
const STYLES: Record<string, string> = {
  table: "border-collapse: collapse; margin: 12px 0",
  th: `border: ${BORDER}; padding: 6px 10px; background: #f6f8fa`,
  td: `border: ${BORDER}; padding: 6px 10px; vertical-align: top`,
  blockquote: `margin: 0; padding-left: 12px; border-left: 3px solid #d0d7de; color: #57606a`,
  pre: "background: #f6f8fa; padding: 8px 12px; overflow-x: auto",
};

type Redact = (value: string) => string;

function redactProperties(properties: Properties, redact: Redact): Properties {
  return Object.fromEntries(
    Object.entries(properties).map(([name, value]) => [
      name,
      typeof value === "string"
        ? redact(value)
        : Array.isArray(value)
          ? value.map((item) => (typeof item === "string" ? redact(item) : item))
          : value,
    ]),
  );
}

function emailSafe(nodes: readonly RootContent[], redact: Redact): ElementContent[] {
  return nodes.flatMap((node): ElementContent[] => {
    if (node.type === "text") return [{ type: "text", value: redact(node.value) }];
    if (node.type !== "element") return [];
    // A remote image loads when the email is opened, telling its host who read it and when.
    if (node.tagName === "img") {
      const alt = redact(String(node.properties.alt ?? ""));
      return alt ? [{ type: "text", value: alt }] : [];
    }
    const children = emailSafe(node.children, redact);
    const properties = redactProperties(node.properties, redact);
    if (node.tagName === "a" && !LINK_PROTOCOL.test(String(properties.href ?? ""))) {
      return children;
    }
    const style = STYLES[node.tagName];
    return [
      {
        ...node,
        properties: {
          // Browsers center a header cell the column left unaligned.
          ...(node.tagName === "th" ? { align: "left" } : {}),
          ...properties,
          ...(style ? { style } : {}),
        },
        children,
      },
    ];
  });
}

/** Text and attribute characters: a reference link's address counts at every use. */
function contentLength(nodes: readonly RootContent[]): number {
  let length = 0;
  for (const node of nodes) {
    if (node.type === "text") length += node.value.length;
    if (node.type !== "element") continue;
    for (const value of Object.values(node.properties)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (typeof item === "string") length += item.length;
      }
    }
    length += contentLength(node.children);
  }
  return length;
}

/**
 * The HTML part of an email whose text is Markdown, drawn as the chat draws a bot's message.
 * Raw HTML, images and links other than web and mailto addresses stay out, so the email shows
 * only what its plain-text part says. `redact` sees every decoded value, since a character
 * reference spells out what the text itself does not; `visibleText` is what a reader sees, so
 * the caller can check a value that formatting splits across elements. Undefined past
 * `maxChars` of content, measured before anything is copied out.
 */
export function emailHtmlFromMarkdown(
  markdown: string,
  { redact, maxChars }: { redact: Redact; maxChars: number },
): { html: string; visibleText: string } | undefined {
  const mdast = markdownParser.runSync(markdownParser.parse(markdown));
  const root = toHast(mdast as Parameters<typeof toHast>[0]) as Root;
  if (contentLength(root.children) > maxChars) return undefined;
  const safe: Root = { type: "root", children: emailSafe(root.children, redact) };
  return {
    html: `<!doctype html><html><head><meta charset="utf-8"></head><body style="font-family: Arial, sans-serif; font-size: 14px; line-height: 1.5; color: #1f2328">${toHtml(safe)}</body></html>`,
    visibleText: toText(safe),
  };
}
