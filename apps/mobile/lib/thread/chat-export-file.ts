/** The server's file name, unless it could leave the export's own folder. */
export function chatExportFileName(fileName: string): string {
  return /^[^/\\.][^/\\]*$/.test(fileName) ? fileName : "chat.md";
}
