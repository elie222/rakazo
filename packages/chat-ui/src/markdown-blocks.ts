import { useMemo, useRef } from "react";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import type { PluggableList } from "unified";
import { unified } from "unified";
import { chatMathSyntax } from "./markdown-math";

export const remarkPlugins: PluggableList = [remarkGfm, ...chatMathSyntax, remarkBreaks];
export const blockParser = unified().use(remarkParse).use(remarkPlugins);

// A block is keyed by its kind and how many of that kind precede it, as react-markdown keys
// elements, so a table keeps its sort, page and dialog when text before it changes.
type SourceBlock = { start: number; source: string; type: string; key: string };
type SplitMode = "blocks" | "bubbles";
type SplitSource = { text: string; blocks: SourceBlock[] };

export function hasReplyBreak(text: string) {
  return /\n[ \t]*\r?\n/.test(text);
}

type MarkdownNode = ReturnType<typeof blockParser.parse>["children"][number];

// Definitions inside lists or quotes can still resolve references elsewhere in the reply.
function hasDefinition(node: MarkdownNode): boolean {
  return (
    node.type === "definition" ||
    node.type === "footnoteDefinition" ||
    ("children" in node && node.children.some(hasDefinition))
  );
}

function bubbleStarts(text: string, children: MarkdownNode[]) {
  const starts: MarkdownNode[] = [];
  let bracketMath = false;
  for (const [index, child] of children.entries()) {
    // A skipped HTML block stays in the source of a neighbouring bubble.
    if (child.type === "html") continue;
    const continuedMath = bracketMath;
    if (child.type === "paragraph") {
      if (child.children.every((part) => part.type === "html")) continue;
      // The parser ends a paragraph at a blank line even between standalone \[ and \] lines.
      const source = text.slice(child.position?.start.offset, child.position?.end.offset);
      if (/^ {0,3}\\\[[ \t]*$/m.test(source)) bracketMath = true;
      if (bracketMath && /\\\][ \t]*$/m.test(source)) bracketMath = false;
    }
    if (continuedMath) continue;
    const end = children[index - 1]?.position?.end.line;
    if (
      !starts.length ||
      (end !== undefined && child.position && child.position.start.line > end + 1)
    ) {
      starts.push(child);
    }
  }
  return starts;
}

/**
 * Top-level blocks of streamed text. Appended text can still change the last block, or join the
 * one before it (a list continued after a blank line), so only those two are parsed again.
 */
export function splitSource(text: string, mode: SplitMode, previous?: SplitSource): SplitSource {
  const whole = { text, blocks: [{ start: 0, source: text, type: "root", key: "root-0" }] };
  if (mode === "bubbles" && !hasReplyBreak(text)) return whole;
  const kept = previous && text.startsWith(previous.text) ? previous.blocks.slice(0, -2) : [];
  const from = previous?.blocks[kept.length]?.start ?? 0;
  const tail = text.slice(from);
  let parsed: { start: number; type: string }[];
  try {
    const children = blockParser.parse(tail).children;
    if (tail.includes("]:") && children.some(hasDefinition)) return whole;
    const starts = mode === "bubbles" ? bubbleStarts(tail, children) : children;
    parsed = starts.map((child, index) => ({
      start: index === 0 ? 0 : tail.lastIndexOf("\n", (child.position?.start.offset ?? 1) - 1) + 1,
      type: child.type,
    }));
  } catch {
    return whole;
  }
  if (parsed.length === 0) parsed = [{ start: 0, type: "root" }];
  const counts = new Map<string, number>();
  for (const block of kept) counts.set(block.type, (counts.get(block.type) ?? 0) + 1);
  return {
    text,
    blocks: [
      ...kept,
      ...parsed.map(({ start, type }, index) => {
        const count = counts.get(type) ?? 0;
        counts.set(type, count + 1);
        return {
          start: from + start,
          source: tail.slice(start, parsed[index + 1]?.start ?? tail.length),
          type,
          key: mode === "bubbles" && from + start === 0 ? "root-0" : `${type}-${count}`,
        };
      }),
    ],
  };
}

export function useMarkdownBlocks(text: string, mode: SplitMode | false) {
  const previousSplit = useRef<SplitSource | undefined>(undefined);
  return useMemo(() => {
    previousSplit.current = mode ? splitSource(text, mode, previousSplit.current) : undefined;
    return previousSplit.current?.blocks;
  }, [text, mode]);
}
