import { ATTACHMENT_ALLOWED_MIME_TYPES, ATTACHMENT_PLAIN_TEXT_EXTENSIONS } from "@rakazo/contracts";

/**
 * Android's document picker can filter out CSV files when the accept attribute
 * combines many MIME types. Allow the picker to show files on Android; the
 * attachment preparation and API still reject unsupported formats and sizes.
 */
export function attachmentPickerAccept(userAgent: string): string {
  if (/\bAndroid\b/i.test(userAgent)) return "*/*";
  return [
    ...ATTACHMENT_ALLOWED_MIME_TYPES,
    ...ATTACHMENT_PLAIN_TEXT_EXTENSIONS,
    ".zip",
    ".rar",
    ".7z",
    ".csv",
    ".tsv",
    ".xls",
    ".xlsx",
    ".docx",
    ".pptx",
    ".epub",
  ].join(",");
}
