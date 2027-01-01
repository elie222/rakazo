import { chatParser } from "@rakazo/core/user-markdown";
import { containsRtlLetter, isRtlText, majorityDirection } from "../text-direction";

// Every code block needs a fence, four spaces or a tab; every bot row asks, so most skip the parse.
const MAY_HOLD_CODE = /```|~~~| {4}|\t/;

type MdastRoot = ReturnType<typeof chatParser.parse>;
type MdastNode =
  | MdastRoot
  | MdastRoot["children"][number]
  | { type: string; [key: string]: unknown };

/** The code of each fenced or indented block in a message, as its copy button copies it. */
export function markdownCodeBlocks(markdown: string): string[] {
  if (!MAY_HOLD_CODE.test(markdown)) return [];
  const blocks: string[] = [];
  function visit(node: MdastNode) {
    if (node.type === "code" && typeof node.value === "string") {
      if (/\S/.test(node.value)) blocks.push(node.value);
      return;
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (const child of node.children) visit(child as MdastNode);
    }
  }
  visit(chatParser.parse(markdown));
  return blocks;
}

const NON_ASCII = /[\u0080-\uffff]/;
const BARE_URL_TOUCHING_NON_ASCII =
  /[\u0080-\uffff]https?:\/\/|https?:\/\/[^\s<>]*[\u0080-\uffff]/i;

/**
 * Bare web links that touch or hold non-ASCII text, as `<link>`. The native parser would leave
 * them as plain text, so a link in CJK prose could not be opened.
 */
export function wrapBareLinks(markdown: string): string {
  if (!BARE_URL_TOUCHING_NON_ASCII.test(markdown)) return markdown;
  let result = "";
  let offset = 0;
  type Node = MdastRoot | MdastRoot["children"][number];
  function visit(node: Node) {
    if (node.type === "link") {
      const start = node.position?.start.offset ?? 0;
      const end = node.position?.end.offset ?? 0;
      const source = markdown.slice(start, end);
      const touching = markdown.slice(Math.max(start - 1, 0), end + 1);
      if (/^https?:/i.test(source) && NON_ASCII.test(touching) && !source.includes(">")) {
        result += `${markdown.slice(offset, start)}<${source}>`;
        offset = end;
      }
    } else if ("children" in node) for (const child of node.children) visit(child);
  }
  visit(chatParser.parse(markdown));
  return result + markdown.slice(offset);
}

const DIRECTION_MARK = { ltr: "\u200E", rtl: "\u200F" } as const;
const TASK_BOX = /^\[[ xX]\]\s+/;

function collectInlineText(
  children: readonly MdastNode[],
  labels: ReadonlyMap<string, string>,
  prose: string[],
  visible: string[],
) {
  for (const child of children) {
    if (child.type === "inlineCode" && typeof child.value === "string") {
      visible.push(child.value);
    } else if (child.type === "text" && typeof child.value === "string") {
      prose.push(child.value);
      visible.push(child.value);
    } else if (child.type === "link" && Array.isArray(child.children)) {
      const href = typeof child.url === "string" ? child.url : null;
      const singleText =
        child.children.length === 1 &&
        child.children[0]?.type === "text" &&
        typeof child.children[0].value === "string"
          ? child.children[0].value
          : null;
      if (singleText !== null) {
        const text = (href && labels.get(href)) || singleText;
        prose.push(text);
        visible.push(text);
      } else {
        collectInlineText(child.children as MdastNode[], labels, prose, visible);
      }
    } else if ("children" in child && Array.isArray(child.children)) {
      collectInlineText(child.children as MdastNode[], labels, prose, visible);
    }
  }
}

/**
 * Native text follows the first letter, including inline code. Match the web's majority
 * direction for visible text. For auto direction the browser ignores isolated inline code.
 */
export function markBlockDirections(markdown: string, labels: ReadonlyMap<string, string>): string {
  if (!containsRtlLetter(markdown)) return markdown;
  const source = markdown.replace(/\r\n?/g, "\n");
  const lines = source.split("\n");
  let marked = false;

  function visit(node: MdastNode) {
    if (
      (node.type === "paragraph" || node.type === "heading") &&
      Array.isArray(node.children) &&
      node.children.length > 0
    ) {
      const prose: string[] = [];
      const visible: string[] = [];
      collectInlineText(node.children as MdastNode[], labels, prose, visible);
      const words = prose.join(" ").replace(TASK_BOX, "");
      const visibleText = visible.join(" ").replace(TASK_BOX, "");
      if (!/\p{L}/u.test(words)) return;
      const rtl = isRtlText(words) || majorityDirection(visibleText) === "rtl";
      if (rtl === isRtlText(visibleText)) return;
      const direction = rtl ? "rtl" : "ltr";
      const anchor =
        node.type === "heading"
          ? ((node.children[0] as { position?: { start?: { line: number; column: number } } })
              ?.position?.start ??
            (node as { position?: { start?: { line: number; column: number } } }).position?.start)
          : (node as { position?: { start?: { line: number; column: number } } }).position?.start;
      if (!anchor) return;
      const lineIndex = anchor.line - 1;
      const line = lines[lineIndex];
      if (line === undefined) return;
      const baseColumn = anchor.column - 1;
      const column = baseColumn + (TASK_BOX.exec(line.slice(baseColumn))?.[0].length ?? 0);
      lines[lineIndex] = line.slice(0, column) + DIRECTION_MARK[direction] + line.slice(column);
      marked = true;
      return;
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (const child of node.children) visit(child as MdastNode);
    }
  }

  visit(chatParser.parse(source));
  return marked ? lines.join("\n") : markdown;
}
