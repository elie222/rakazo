/**
 * The files pdf.js fetches while drawing: character maps for fonts that rely on them (common in
 * Chinese, Japanese and Korean PDFs), the standard fonts a PDF may leave out, and its image
 * decoders. The web server serves them beside the app, under the version that uses them.
 */
export const PDFJS_ASSET_FOLDERS = ["cmaps", "standard_fonts", "wasm"] as const;

export function pdfjsAssetsPath(version: string): string {
  return `assets/pdfjs-${version}/`;
}
