import type { OfficePreviewKind } from "@rakazo/contracts";
import { PdfPages } from "./pdf-pages";
import { SandboxedPages } from "./sandboxed-pages";
import { SpreadsheetViewer } from "./spreadsheet-viewer";

/** What the paged viewer shows: a PDF as is, an office file through its own viewer. */
export type PagedPreviewKind = OfficePreviewKind | "pdf";

/**
 * A paged file drawn in the browser from its bytes: a spreadsheet as a grid, a PDF by pdf.js,
 * and a Word or PowerPoint file as HTML in the sandboxed viewer. Nothing is converted on a server.
 */
export function OfficePreview({
  kind,
  bytes,
  name,
  mimeType,
}: {
  kind: PagedPreviewKind;
  bytes: Uint8Array;
  name: string;
  mimeType: string;
}) {
  if (kind === "spreadsheet")
    return <SpreadsheetViewer bytes={bytes} mimeType={mimeType} name={name} />;
  if (kind === "pdf") return <PdfPages bytes={bytes} title={name} />;
  return (
    <SandboxedPages
      key={kind}
      bytes={bytes}
      unit={kind === "presentation" ? "slide" : "page"}
      title={name}
    />
  );
}
