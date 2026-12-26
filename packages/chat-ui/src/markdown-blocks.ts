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

// Link and footnote definitions apply to the whole document, so such text is never split.
const definition = /\]:/;

/**
 * Top-level blocks of streamed text. Appended text can still change the last block, or join the
 * one before it (a list continued after a blank line), so only those two are parsed again.
 */
export function splitSource(text: string, mode: SplitMode, previous?: SplitSource): SplitSource {
  const whole = { text, blocks: [{ start: 0, source: text, type: "root", key: "root-0" }] };
  if (definition.test(text)) return whole;
  const kept = previous && text.startsWith(previous.text) ? previous.blocks.slice(0, -2) : [];
  const from = previous?.blocks[kept.length]?.start ?? 0;
  const tail = text.slice(from);
  let parsed: { start: number; type: string }[];
  try {
    const children = blockParser.parse(tail).children;
    parsed = [];
    for (const [index, child] of children.entries()) {
      // Bubbles need a blank line between top-level blocks. Keep a heading and the list
      // immediately below it together, even if the list has blank lines between items.
      if (mode === "bubbles" && index > 0) {
        const end = children[index - 1]?.position?.end.line;
        if (end === undefined || !child.position || child.position.start.line <= end + 1) continue;
      }
      parsed.push({
        start:
          index === 0 ? 0 : tail.lastIndexOf("\n", (child.position?.start.offset ?? 1) - 1) + 1,
        type: child.type,
      });
    }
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
          key: `${type}-${count}`,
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
