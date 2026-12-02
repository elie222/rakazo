import { useLingui } from "@lingui/react/macro";
import { Spinner } from "@rakazo/ui-web";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";
import { Notice } from "../Notice";
import { PagedToolbar } from "./paged-toolbar";
import { PdfThumbnails } from "./pdf-thumbnails";
import { useThumbnailRail } from "./thumbnail-rail";
import { usePageTracker } from "./use-page-tracker";

/** Pages this far from the one in view are drawn ahead of being scrolled to. */
const DRAW_AHEAD = 2;

/** pdf.js, and its worker from this app's own bundle, loaded on the first PDF opened. */
async function openPdf(bytes: Uint8Array): Promise<PDFDocumentProxy> {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerPort ??= new Worker(
    new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url),
    { type: "module" },
  );
  return pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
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
    let opened: PDFDocumentProxy | undefined;
    setState({ status: "loading" });
    openPdf(bytes)
      .then(async (pdf) => {
        opened = pdf;
        const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
        if (!cancelled) setState({ status: "ready", pdf, ratio: first.height / first.width });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "error" });
      });
    return () => {
      cancelled = true;
      void opened?.destroy();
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
            ratio={ratio}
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
          {Array.from({ length: pdf.numPages }, (_, index) => (
            <PdfPage
              key={index}
              pdf={pdf}
              index={index}
              ratio={ratio}
              near={Math.abs(index + 1 - page) <= DRAW_AHEAD}
              pageRef={register(index)}
            />
          ))}
        </section>
      </div>
    </div>
  );
}

function PdfPage({
  pdf,
  index,
  ratio,
  near,
  pageRef,
}: {
  pdf: PDFDocumentProxy;
  index: number;
  ratio: number;
  near: boolean;
  pageRef: (element: HTMLElement | null) => void;
}) {
  const { t } = useLingui();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);
  const number = index + 1;

  useEffect(() => {
    const target = canvas.current;
    if (!near || drawn || !target) return;
    let task: RenderTask | undefined;
    let cancelled = false;
    void pdf.getPage(index + 1).then(async (page) => {
      if (cancelled) return;
      const base = page.getViewport({ scale: 1 });
      const width = (target.parentElement?.clientWidth || 800) * window.devicePixelRatio;
      const viewport = page.getViewport({ scale: width / base.width });
      target.width = viewport.width;
      target.height = viewport.height;
      task = page.render({ canvas: target, viewport });
      await task.promise.then(
        () => !cancelled && setDrawn(true),
        (error: unknown) => {
          // Scrolling away cancels a draw; anything else is a real failure.
          if ((error as { name?: string } | null)?.name !== "RenderingCancelledException")
            throw error;
        },
      );
    });
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [pdf, index, near, drawn]);

  return (
    <div
      ref={pageRef}
      className="mx-auto mb-3 w-full overflow-hidden bg-white shadow-sm"
      style={{ aspectRatio: `1 / ${ratio}` }}
    >
      <canvas ref={canvas} aria-label={t`Page ${number}`} className="block h-full w-full" />
    </div>
  );
}
