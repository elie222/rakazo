import { useLingui } from "@lingui/react/macro";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Spinner } from "@rakazo/ui-web";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import type { RefObject } from "react";
import { useEffect, useRef, useState } from "react";
import { useNearViewport } from "../../lib/use-near-viewport";
import { Notice } from "../Notice";
import { pdfjsAssetsPath } from "./pdfjs-assets";

type ViewerState =
  | { status: "loading"; bytes: Uint8Array }
  | { status: "error"; bytes: Uint8Array }
  | {
      status: "ready";
      bytes: Uint8Array;
      pdf: PDFDocumentProxy;
      ratio: number;
      key: number;
    };

/** A PDF as a responsive column of canvases drawn by a bundled pdf.js worker. */
export function PdfViewer({ bytes, title }: { bytes: Uint8Array; title: string }) {
  const { t } = useLingui();
  const documentKey = useRef(0);
  const [state, setState] = useState<ViewerState>({ status: "loading", bytes });
  const current: ViewerState = state.bytes === bytes ? state : { status: "loading", bytes };

  useEffect(() => {
    let cancelled = false;
    let task: PDFDocumentLoadingTask | undefined;
    let worker: Worker | undefined;
    setState({ status: "loading", bytes });
    void (async () => {
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      if (cancelled) return;
      const port = new Worker(
        new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url),
        { type: "module" },
      );
      worker = port;
      if (cancelled) {
        port.terminate();
        worker = undefined;
        return;
      }
      const assets = `${import.meta.env.BASE_URL}${pdfjsAssetsPath(pdfjs.version)}`;
      const previousPort = pdfjs.GlobalWorkerOptions.workerPort;
      pdfjs.GlobalWorkerOptions.workerPort = port;
      let loading: PDFDocumentLoadingTask;
      try {
        loading = pdfjs.getDocument({
          data: bytes.slice(),
          cMapUrl: `${assets}cmaps/`,
          cMapPacked: true,
          standardFontDataUrl: `${assets}standard_fonts/`,
          wasmUrl: `${assets}wasm/`,
        });
      } finally {
        pdfjs.GlobalWorkerOptions.workerPort = previousPort;
      }
      task = loading;
      const pdf = await loading.promise;
      const first = await pdf.getPage(1);
      const viewport = first.getViewport({ scale: 1 });
      if (!cancelled) {
        documentKey.current += 1;
        setState({
          status: "ready",
          bytes,
          pdf,
          ratio: viewport.height / viewport.width,
          key: documentKey.current,
        });
      }
    })().catch(() => {
      if (!cancelled) setState({ status: "error", bytes });
    });
    return () => {
      cancelled = true;
      const closing = task?.destroy();
      if (closing) {
        void bestEffort("Close a PDF", closing).finally(() => worker?.terminate());
      } else {
        worker?.terminate();
      }
    };
  }, [bytes]);

  if (current.status === "loading") {
    return (
      <div className="grid h-full place-items-center text-muted-foreground">
        <Spinner aria-label={t`Preparing preview…`} />
      </div>
    );
  }
  if (current.status === "error") {
    return (
      <Notice tone="error" className="m-5">
        {t`Could not preview this document. You can still download it.`}
      </Notice>
    );
  }
  return (
    <PdfPageList
      key={current.key}
      pdf={current.pdf}
      ratio={current.ratio}
      title={title}
      onError={() => setState({ status: "error", bytes })}
    />
  );
}

function PdfPageList({
  pdf,
  ratio,
  title,
  onError,
}: {
  pdf: PDFDocumentProxy;
  ratio: number;
  title: string;
  onError: () => void;
}) {
  return (
    <section aria-label={title} className="h-full w-full overflow-y-auto bg-muted p-3">
      {Array.from({ length: pdf.numPages }, (_, index) => (
        <PdfPage key={index} pdf={pdf} number={index + 1} ratio={ratio} onError={onError} />
      ))}
    </section>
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

function isRenderCancelled(error: unknown) {
  return error instanceof Error && error.name === "RenderingCancelledException";
}

/**
 * One page, drawn near the viewport at the width it is shown so it stays sharp as the panel widens.
 * The redraw goes to a canvas of its own and replaces the shown one once done, so it never flashes
 * blank.
 */
function PdfPage({
  pdf,
  number,
  ratio,
  onError,
}: {
  pdf: PDFDocumentProxy;
  number: number;
  ratio: number;
  onError: () => void;
}) {
  const { t } = useLingui();
  const frame = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawn = useRef(0);
  const [pageRatio, setPageRatio] = useState(ratio);
  const width = useWidth(frame);
  const near = useNearViewport(frame);
  const pixels = Math.round(width * (window.devicePixelRatio || 1));

  useEffect(() => {
    const target = canvas.current;
    if (!near || !target || pixels === 0 || drawn.current === pixels) return;
    let task: RenderTask | undefined;
    let cancelled = false;
    void bestEffort(
      `Draw page ${number} of a PDF`,
      pdf
        .getPage(number)
        .then(async (page) => {
          if (cancelled) return;
          const base = page.getViewport({ scale: 1 });
          if (!cancelled) setPageRatio(base.height / base.width);
          const viewport = page.getViewport({ scale: pixels / base.width });
          const drawing = document.createElement("canvas");
          drawing.width = viewport.width;
          drawing.height = viewport.height;
          task = page.render({ canvas: drawing, viewport });
          try {
            await task.promise;
          } catch (error) {
            if (isRenderCancelled(error)) return;
            throw error;
          }
          if (cancelled) return;
          target.width = drawing.width;
          target.height = drawing.height;
          target.getContext?.("2d")?.drawImage(drawing, 0, 0);
          drawn.current = pixels;
        })
        .catch((error) => {
          if (cancelled) return;
          onError();
          throw error;
        }),
    );
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [pdf, number, near, pixels]);

  return (
    <div
      ref={frame}
      className="mx-auto mb-3 w-full overflow-hidden bg-white shadow-sm"
      style={{ aspectRatio: `1 / ${pageRatio}` }}
    >
      <canvas ref={canvas} aria-label={t`Page ${number}`} className="block h-full w-full" />
    </div>
  );
}
