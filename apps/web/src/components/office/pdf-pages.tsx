import { useLingui } from "@lingui/react/macro";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Spinner } from "@rakazo/ui-web";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import type { RefObject } from "react";
import { useEffect, useRef, useState } from "react";
import { Notice } from "../Notice";
import { PagedToolbar } from "./paged-toolbar";
import type { PageRatios } from "./pdf-drawing";
import { ignoreCancelledRender, usePageRatios } from "./pdf-drawing";
import { PdfThumbnails } from "./pdf-thumbnails";
import { pdfjsAssetsPath } from "./pdfjs-assets";
import { useThumbnailRail } from "./thumbnail-rail";
import { usePageTracker } from "./use-page-tracker";

/** Pages this far from the one in view are drawn ahead of being scrolled to. */
const DRAW_AHEAD = 2;
/** Pages further than this from the one in view give back their pixels until they near again. */
const KEEP_DRAWN = 6;

/**
 * pdf.js, its worker from this app's own bundle, and the character maps, fonts and decoders the
 * web server serves for it, loaded on the first PDF opened.
 */
async function loadPdf(bytes: Uint8Array): Promise<PDFDocumentLoadingTask> {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerPort ??= new Worker(
    new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url),
    { type: "module" },
  );
  const assets = `${import.meta.env.BASE_URL}${pdfjsAssetsPath(pdfjs.version)}`;
  return pdfjs.getDocument({
    data: bytes.slice(),
    cMapUrl: `${assets}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${assets}standard_fonts/`,
    wasmUrl: `${assets}wasm/`,
  });
}

/** A PDF as a column of pages, drawn by pdf.js; the page picker follows the scroll. */
export function PdfPages({ bytes, title }: { bytes: Uint8Array; title: string }) {
  const { t } = useLingui();
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "ready"; pdf: PDFDocumentProxy; ratio: number }
    | { status: "error" }
  >({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    let task: PDFDocumentLoadingTask | undefined;
    setState({ status: "loading" });
    loadPdf(bytes)
      .then(async (loading) => {
        // Closed before pdf.js loaded: nothing was opened.
        if (cancelled) return;
        task = loading;
        const pdf = await loading.promise;
        const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
        if (!cancelled) setState({ status: "ready", pdf, ratio: first.height / first.width });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "error" });
      });
    return () => {
      cancelled = true;
      // Destroying the loading task also releases a document still being read.
      void bestEffort("Close a PDF", task?.destroy());
    };
  }, [bytes]);

  if (state.status === "loading") {
    return (
      <div className="grid h-full place-items-center text-muted-foreground">
        <Spinner aria-label={t`Preparing preview…`} />
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <Notice tone="error" className="m-5">
        {t`Could not preview this document. You can still download it.`}
      </Notice>
    );
  }
  return <PdfPageList pdf={state.pdf} ratio={state.ratio} title={title} />;
}

function PdfPageList({
  pdf,
  ratio,
  title,
}: {
  pdf: PDFDocumentProxy;
  ratio: number;
  title: string;
}) {
  const { scroller, register, page, goTo, release } = usePageTracker(pdf.numPages);
  const rail = useThumbnailRail("page");
  const ratios = usePageRatios(ratio);
  return (
    <div ref={rail.viewer} className="flex h-full min-h-0 flex-col">
      <PagedToolbar
        page={page}
        pageCount={pdf.numPages}
        unit="page"
        onPageChange={goTo}
        thumbnailsShown={rail.shown}
        onToggleThumbnails={rail.toggle}
      />
      <div className="flex min-h-0 flex-1">
        {rail.shown ? (
          <PdfThumbnails
            pdf={pdf}
            ratios={ratios}
            page={page}
            width={rail.width}
            maxWidth={rail.maxWidth}
            onPick={goTo}
            onResize={rail.resize}
          />
        ) : null}
        <section
          ref={scroller}
          aria-label={title}
          onWheel={release}
          onTouchStart={release}
          onPointerDown={release}
          onKeyDown={release}
          className="min-h-0 flex-1 overflow-y-auto bg-muted p-3"
        >
          {Array.from({ length: pdf.numPages }, (_, index) => {
            const distance = Math.abs(index + 1 - page);
            return (
              <PdfPage
                key={index}
                pdf={pdf}
                number={index + 1}
                ratios={ratios}
                draw={distance <= DRAW_AHEAD}
                keep={distance <= KEEP_DRAWN}
                pageRef={register(index)}
              />
            );
          })}
        </section>
      </div>
    </div>
  );
}

/** How wide an element is laid out, followed as it resizes. */
function useWidth(element: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const target = element.current;
    if (!target) return;
    setWidth(target.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(target.clientWidth));
    observer.observe(target);
    return () => observer.disconnect();
  }, [element]);
  return width;
}

/**
 * One page, drawn at the width it is shown so it stays sharp as the panel widens. A redraw goes
 * to a canvas of its own and replaces the shown one once done, so the page never flashes blank.
 */
function PdfPage({
  pdf,
  number,
  ratios,
  draw,
  keep,
  pageRef,
}: {
  pdf: PDFDocumentProxy;
  number: number;
  ratios: PageRatios;
  draw: boolean;
  keep: boolean;
  pageRef: (element: HTMLElement | null) => void;
}) {
  const { t } = useLingui();
  const frame = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const width = useWidth(frame);
  const pixels = Math.round(width * window.devicePixelRatio);
  const { measured } = ratios;

  useEffect(() => {
    const target = canvas.current;
    if (!keep && target) {
      target.width = 0;
      target.height = 0;
    }
  }, [keep]);

  useEffect(() => {
    const target = canvas.current;
    if (!draw || !target || pixels === 0 || target.width === pixels) return;
    let task: RenderTask | undefined;
    let cancelled = false;
    void bestEffort(
      `Draw page ${number} of a PDF`,
      pdf.getPage(number).then(async (page) => {
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        measured(number, base.height / base.width);
        const viewport = page.getViewport({ scale: pixels / base.width });
        const drawing = document.createElement("canvas");
        drawing.width = viewport.width;
        drawing.height = viewport.height;
        task = page.render({ canvas: drawing, viewport });
        await task.promise.then(() => {
          target.width = drawing.width;
          target.height = drawing.height;
          target.getContext("2d")?.drawImage(drawing, 0, 0);
        }, ignoreCancelledRender);
      }),
    );
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [pdf, number, draw, pixels, measured]);

  return (
    <div
      ref={(element) => {
        frame.current = element;
        pageRef(element);
      }}
      className="mx-auto mb-3 w-full overflow-hidden bg-white shadow-sm"
      style={{ aspectRatio: `1 / ${ratios.of(number)}` }}
    >
      <canvas ref={canvas} aria-label={t`Page ${number}`} className="block h-full w-full" />
    </div>
  );
}
