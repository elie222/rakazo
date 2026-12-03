import { useLingui } from "@lingui/react/macro";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import type { PointerEvent } from "react";
import { useEffect, useRef, useState } from "react";
import type { PageRatios } from "./pdf-drawing";
import { ignoreCancelledRender } from "./pdf-drawing";
import { RAIL_MIN_WIDTH } from "./thumbnail-rail";

/** Thumbnails are drawn once at this width and scaled by CSS as the column is resized. */
const DRAW_WIDTH = 240;

/**
 * A PDF's pages as a column of small pictures, each drawn by pdf.js only once it nears the
 * column's view. The page in view is marked and kept in sight; picking one goes to it.
 */
export function PdfThumbnails({
  pdf,
  ratios,
  page,
  width,
  maxWidth,
  onPick,
  onResize,
}: {
  pdf: PDFDocumentProxy;
  ratios: PageRatios;
  page: number;
  width: number;
  maxWidth: number;
  onPick: (page: number) => void;
  onResize: (width: number) => void;
}) {
  const { t } = useLingui();
  const rail = useRef<HTMLElement>(null);
  const [near, setNear] = useState<ReadonlySet<number>>(() => new Set());

  useEffect(() => {
    const root = rail.current;
    if (!root) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const seen = entries
          .filter((entry) => entry.isIntersecting)
          .map((entry) => Number((entry.target as HTMLElement).dataset.thumbnail));
        if (seen.length > 0) setNear((previous) => new Set([...previous, ...seen]));
      },
      { root, rootMargin: "400px 0px" },
    );
    for (const element of root.querySelectorAll("[data-thumbnail]")) observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const root = rail.current;
    const current = root?.querySelector<HTMLElement>(`[data-thumbnail="${page}"]`);
    if (!root || !current) return;
    const top = current.offsetTop - 8;
    const bottom = current.offsetTop + current.offsetHeight + 8;
    if (top < root.scrollTop) root.scrollTop = top;
    else if (bottom > root.scrollTop + root.clientHeight)
      root.scrollTop = bottom - root.clientHeight;
  }, [page]);

  return (
    <div className="relative flex shrink-0" style={{ width }}>
      <nav
        ref={rail}
        aria-label={t`Thumbnails`}
        className="min-h-0 w-full overflow-y-auto overscroll-contain border-e border-border bg-muted/60 p-2"
      >
        {Array.from({ length: pdf.numPages }, (_, index) => {
          const number = index + 1;
          return (
            <button
              key={number}
              type="button"
              data-thumbnail={number}
              aria-label={t`Page ${number}`}
              aria-current={number === page ? "page" : undefined}
              onClick={() => onPick(number)}
              className={`group mb-2.5 block w-full cursor-pointer text-center text-caption focus-visible:outline-none ${number === page ? "font-semibold text-foreground" : "text-muted-foreground"}`}
            >
              <span
                className={`block overflow-hidden rounded-sm bg-white shadow-sm outline-offset-2 group-focus-visible:ring-2 group-focus-visible:ring-ring ${number === page ? "outline-2 outline-foreground" : ""}`}
                style={{ aspectRatio: `1 / ${ratios.of(number)}` }}
              >
                {near.has(number) ? (
                  <ThumbnailCanvas pdf={pdf} number={number} onMeasured={ratios.measured} />
                ) : null}
              </span>
              <span className="mt-0.5 block tabular-nums">{number}</span>
            </button>
          );
        })}
      </nav>
      <RailGrip width={width} maxWidth={maxWidth} onResize={onResize} />
    </div>
  );
}

function ThumbnailCanvas({
  pdf,
  number,
  onMeasured,
}: {
  pdf: PDFDocumentProxy;
  number: number;
  onMeasured: PageRatios["measured"];
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const target = canvas.current;
    if (!target) return;
    let task: RenderTask | undefined;
    let cancelled = false;
    // A thumbnail left blank is no reason to stop the viewer, but the failure is still reported.
    void bestEffort(
      `Draw the thumbnail of page ${number} of a PDF`,
      pdf.getPage(number).then(async (page) => {
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        onMeasured(number, base.height / base.width);
        const viewport = page.getViewport({ scale: DRAW_WIDTH / base.width });
        target.width = viewport.width;
        target.height = viewport.height;
        task = page.render({ canvas: target, viewport });
        await task.promise.catch(ignoreCancelledRender);
      }),
    );
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [pdf, number, onMeasured]);
  return <canvas ref={canvas} className="block h-full w-full" />;
}

/** The column's edge, dragged or moved with the arrow keys to make it wider or narrower. */
function RailGrip({
  width,
  maxWidth,
  onResize,
}: {
  width: number;
  maxWidth: number;
  onResize: (width: number) => void;
}) {
  const { t } = useLingui();
  const drag = useRef<{ x: number; width: number; direction: number } | null>(null);
  const stop = (event: PointerEvent<HTMLHRElement>) => {
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };
  return (
    <hr
      tabIndex={0}
      aria-label={t`Resize thumbnails`}
      aria-orientation="vertical"
      aria-valuemin={RAIL_MIN_WIDTH}
      aria-valuemax={maxWidth}
      aria-valuenow={width}
      className="absolute inset-y-0 -end-1 z-10 m-0 h-full w-2 cursor-col-resize touch-none border-0 bg-transparent hover:bg-border focus-visible:bg-border focus-visible:outline-none"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          x: event.clientX,
          width,
          direction: document.documentElement.dir === "rtl" ? -1 : 1,
        };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start) onResize(start.width + (event.clientX - start.x) * start.direction);
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onLostPointerCapture={() => {
        drag.current = null;
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const direction = document.documentElement.dir === "rtl" ? -1 : 1;
        onResize(width + (event.key === "ArrowRight" ? 16 : -16) * direction);
      }}
    />
  );
}
