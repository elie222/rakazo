import type { Markish, RenderFunction } from "@observablehq/plot";
import { plot } from "@observablehq/plot";
import { useLayoutEffect, useRef } from "react";

/** Keep source indices on the marks so keyboard and pointer movement needn't rebuild the plot. */
export function indexedMarks(
  rows: readonly { index: number; comparison?: boolean }[],
): RenderFunction {
  return (index, scales, values, dimensions, context, next) => {
    const group = next!(index, scales, values, dimensions, context);
    group?.querySelectorAll<SVGElement>("path,circle").forEach((element, i) => {
      const row = rows[index[i]!]!;
      element.dataset.index = String(row.index);
      if (row.comparison) element.dataset.comparison = "true";
    });
    return group;
  };
}

/** Plot draws the data in the same pixel coordinates as the Page's labels and hit targets. */
export function PlotLayer({
  width,
  height,
  marks,
  active,
}: {
  active?: number | null;
  width: number;
  height: number;
  marks: Markish[];
}) {
  const ref = useRef<SVGGElement>(null);
  useLayoutEffect(() => {
    const host = ref.current!;
    const chart = plot({
      document: host.ownerDocument,
      width,
      height,
      margin: 0,
      axis: null,
      x: { type: "identity" },
      y: { type: "identity" },
      r: { type: "identity" },
      color: { type: "identity" },
      marks,
    });
    host.replaceChildren(...chart.querySelectorAll(":scope > g"));
  }, [width, height, marks]);
  useLayoutEffect(() => {
    if (active === undefined) return;
    for (const el of ref.current!.querySelectorAll<SVGElement>("[data-index]")) {
      const on = Number(el.dataset.index) === active;
      el.toggleAttribute("data-dim", active !== null && !on);
      el.toggleAttribute("data-active", on);
    }
  }, [active, marks]);
  return <g ref={ref} pointerEvents="none" />;
}
