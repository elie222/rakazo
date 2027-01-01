/** The pdf.js files fetched while drawing: character maps, standard fonts and image decoders. */
export const PDFJS_ASSET_FOLDERS = ["cmaps", "standard_fonts", "wasm"] as const;

export function pdfjsAssetsPath(version: string): string {
  return `assets/pdfjs-${version}/`;
}
