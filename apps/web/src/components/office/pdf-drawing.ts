import { useCallback, useState } from "react";

/** Scrolling away or closing the file cancels a draw, which is not a failure. */
export function ignoreCancelledRender(error: unknown): void {
  if ((error as { name?: string } | null)?.name !== "RenderingCancelledException") throw error;
}

/**
 * Each page's height for its width, known once the page was read; until then a page takes the
 * first page's shape, so the list keeps its length while pages are measured.
 */
export type PageRatios = {
  of: (number: number) => number;
  measured: (number: number, ratio: number) => void;
};

export function usePageRatios(first: number): PageRatios {
  const [ratios, setRatios] = useState<ReadonlyMap<number, number>>(() => new Map());
  const measured = useCallback((number: number, ratio: number) => {
    setRatios((previous) =>
      previous.get(number) === ratio ? previous : new Map(previous).set(number, ratio),
    );
  }, []);
  return { of: (number) => ratios.get(number) ?? first, measured };
}
