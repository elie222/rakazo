import type { ReactElement } from "react";
import { hasDocumentDefinition } from "./markdown";

type SourceBlock = { start: number; source: string; type: string; key: string };
export type SplitSource = { text: string; blocks: SourceBlock[] };

type BlockAst = {
  children: Array<{ type: string; position?: { start: { offset?: number } } }>;
};

type BlockParser = {
  parse(text: string): BlockAst;
};

/**
 * Top-level blocks of streamed text. Appended text can still change the last block, or join the
 * one before it (a list continued after a blank line), so only those two are parsed again.
 */
export function splitMarkdownBlocks(
  text: string,
  previous: SplitSource | undefined,
  parser: BlockParser,
): SplitSource {
  const whole = { text, blocks: [{ start: 0, source: text, type: "root", key: "root-0" }] };
  if (hasDocumentDefinition(text)) return whole;
  const kept = previous && text.startsWith(previous.text) ? previous.blocks.slice(0, -2) : [];
  const from = previous?.blocks[kept.length]?.start ?? 0;
  const tail = text.slice(from);
  let parsed: { start: number; type: string }[];
  try {
    parsed = parser.parse(tail).children.map((child, index) => ({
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
          key: `${type}-${count}`,
        };
      }),
    ],
  };
}

/**
 * Bounded LRU cache of rendered markdown elements, budgeted by total source character length so
 * switching threads reuses completed blocks without retaining unbounded React trees.
 */
export function createRenderedMarkdownCache({
  charLimit = 400_000,
  entryCharLimit = 50_000,
}: {
  charLimit?: number;
  entryCharLimit?: number;
} = {}) {
  const entries = new Map<string, ReactElement>();
  let totalChars = 0;

  return {
    getOrRender(source: string, render: (source: string) => ReactElement): ReactElement {
      if (source.length > entryCharLimit) return render(source);
      let rendered = entries.get(source);
      if (rendered) {
        entries.delete(source);
      } else {
        rendered = render(source);
        totalChars += source.length;
      }
      entries.set(source, rendered);
      for (const oldest of entries.keys()) {
        if (totalChars <= charLimit) break;
        entries.delete(oldest);
        totalChars -= oldest.length;
      }
      return rendered;
    },
    size() {
      return entries.size;
    },
    charCount() {
      return totalChars;
    },
    clear() {
      entries.clear();
      totalChars = 0;
    },
  };
}
