import { chatParser } from "@rakazo/core/user-markdown";
import { createMarkdownIt } from "@ronradtke/react-native-markdown-display";
import { linkifyExplicitUrls } from "../markdown";
import { containsRtlLetter, isRtlText, majorityDirection } from "../text-direction";

const markdownParser = linkifyExplicitUrls(createMarkdownIt());
// Every code block needs a fence, four spaces or a tab; every bot row asks, so most skip the parse.
const MAY_HOLD_CODE = /```|~~~| {4}|\t/;

/** The code of each fenced or indented block in a message, as its copy button copies it. */
export function markdownCodeBlocks(markdown: string): string[] {
  if (!MAY_HOLD_CODE.test(markdown)) return [];
  const tokens: { type: string; content: string }[] = markdownParser.parse(markdown, {});
  return tokens
    .filter((token) => token.type === "fence" || token.type === "code_block")
    .map((token) => token.content.replace(/\n$/, ""))
    .filter((code) => /\S/.test(code));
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
  type Node =
    | ReturnType<typeof chatParser.parse>
    | ReturnType<typeof chatParser.parse>["children"][number];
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

type MarkdownToken = {
  type: string;
  content: string;
  map: [number, number] | null;
  children: MarkdownToken[] | null;
  attrGet(name: string): string | null;
};

const DIRECTION_MARK = { ltr: "\u200E", rtl: "\u200F" } as const;
const TASK_BOX = /^\[[ xX]\]\s+/;

function blockText(children: MarkdownToken[], labels: ReadonlyMap<string, string>) {
  const prose: string[] = [];
  const visible: string[] = [];
  for (const [index, child] of children.entries()) {
    if (child.type === "code_inline") visible.push(child.content);
    if (child.type !== "text") continue;
    const previous = children[index - 1];
    const href =
      previous?.type === "link_open" && children[index + 1]?.type === "link_close"
        ? previous.attrGet("href")
        : null;
    const text = (href && labels.get(href)) || child.content;
    prose.push(text);
    visible.push(text);
  }
  return {
    words: prose.join(" ").replace(TASK_BOX, ""),
    visible: visible.join(" ").replace(TASK_BOX, ""),
  };
}

/**
 * Native text follows the first letter, including inline code. Match the web's majority
 * direction for visible text. For auto direction the browser ignores isolated inline code.
 */
export function markBlockDirections(markdown: string, labels: ReadonlyMap<string, string>): string {
  if (!containsRtlLetter(markdown)) return markdown;
  const source = markdown.replace(/\r\n?/g, "\n");
  const tokens: MarkdownToken[] = markdownParser.parse(source, {});
  const lines = source.split("\n");
  let marked = false;
  tokens.forEach((token, index) => {
    const opener = tokens[index - 1]?.type;
    if (token.type !== "inline" || !token.map) return;
    if (opener !== "paragraph_open" && opener !== "heading_open") return;
    const { words, visible } = blockText(token.children ?? [], labels);
    if (!/\p{L}/u.test(words)) return;
    const rtl = isRtlText(words) || majorityDirection(visible) === "rtl";
    if (rtl === isRtlText(visible)) return;
    const direction = rtl ? "rtl" : "ltr";
    const line = lines[token.map[0]] ?? "";
    const firstLine = token.content.split("\n")[0] ?? "";
    const start = line.indexOf(firstLine);
    if (start < 0) return;
    const column = start + (TASK_BOX.exec(firstLine)?.[0].length ?? 0);
    lines[token.map[0]] = line.slice(0, column) + DIRECTION_MARK[direction] + line.slice(column);
    marked = true;
  });
  return marked ? lines.join("\n") : markdown;
}
