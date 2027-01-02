import type { ReactElement } from "react";

export { type SplitSource, splitMarkdownBlocks } from "./markdown-blocks";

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
