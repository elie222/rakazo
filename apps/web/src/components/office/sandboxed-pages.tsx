import { useLingui } from "@lingui/react/macro";
import { Spinner } from "@rakazo/ui-web";
import { useEffect, useState } from "react";
import { SandboxedHtmlViewer } from "../messages/SandboxedHtmlViewer";
import { Notice } from "../Notice";
import type { PageUnit } from "./page-navigator";
import type { PagedDocument } from "./paged-document";
import { presentationDocument, wordDocument } from "./paged-document";
import { PagedToolbar } from "./paged-toolbar";
import { useThumbnailRail } from "./thumbnail-rail";

/**
 * A Word or PowerPoint file drawn as HTML in the sandboxed viewer, with a page picker that
 * follows what the reader scrolls to and scrolls the document to what they pick.
 */
export function SandboxedPages({
  bytes,
  unit,
  title,
}: {
  bytes: Uint8Array;
  unit: PageUnit;
  title: string;
}) {
  const { t } = useLingui();
  const [state, setState] = useState<
    { status: "loading" } | ({ status: "ready" } & PagedDocument) | { status: "error" }
  >({ status: "loading" });
  const [page, setPage] = useState(1);
  const [request, setRequest] = useState<{ index: number; request: number }>();
  const rail = useThumbnailRail(unit);

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    setPage(1);
    setRequest(undefined);
    const labels = {
      thumbnails: t`Thumbnails`,
      resize: t`Resize thumbnails`,
      thumbnail: (number: number) => (unit === "slide" ? t`Slide ${number}` : t`Page ${number}`),
    };
    (unit === "slide" ? presentationDocument(bytes, labels) : wordDocument(bytes, labels)).then(
      (paged) => !cancelled && setState({ status: "ready", ...paged }),
      () => !cancelled && setState({ status: "error" }),
    );
    return () => {
      cancelled = true;
    };
  }, [bytes, unit]);

  return (
    <div ref={rail.viewer} className="flex h-full min-h-0 flex-col">
      {state.status === "loading" ? (
        <div className="grid h-full place-items-center text-muted-foreground">
          <Spinner aria-label={t`Preparing preview…`} />
        </div>
      ) : state.status === "error" ? (
        <Notice tone="error" className="m-5">
          {t`Could not preview this document. You can still download it.`}
        </Notice>
      ) : (
        <>
          <PagedToolbar
            page={page}
            pageCount={state.pageCount}
            unit={unit}
            thumbnailsShown={rail.shown}
            onToggleThumbnails={rail.toggle}
            onPageChange={(next) => {
              setPage(next);
              setRequest((previous) => ({
                index: next - 1,
                request: (previous?.request ?? 0) + 1,
              }));
            }}
          />
          <div className="min-h-0 flex-1">
            <SandboxedHtmlViewer
              html={state.html}
              title={title}
              pageRequest={request}
              railWidth={rail.shown ? rail.width : 0}
              onFrameMessage={(data) => {
                const message = data as { type?: unknown; index?: unknown; width?: unknown } | null;
                if (message?.type === "rakazo-page:position" && Number.isInteger(message.index)) {
                  setPage(Math.min((message.index as number) + 1, state.pageCount));
                } else if (
                  message?.type === "rakazo-page:rail-width" &&
                  Number.isInteger(message.width) &&
                  (message.width as number) > 0
                ) {
                  rail.resize(message.width as number);
                }
              }}
            />
          </div>
        </>
      )}
    </div>
  );
}
