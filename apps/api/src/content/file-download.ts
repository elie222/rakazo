const MAX_NAME_LENGTH = 150;
const MAX_EXTENSION_LENGTH = 16;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * A file name that is safe in a download's headers and when saved: no control or invisible
 * characters (a right-to-left override could disguise the extension), no path separators or
 * characters a file system refuses, no leading dot, and a length that keeps the extension.
 */
export function safeDownloadName(name: string): string {
  let cleaned = name
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .replace(/[\\/:*?"<>|;]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");
  if (cleaned.length > MAX_NAME_LENGTH) {
    const dot = cleaned.lastIndexOf(".");
    const extension =
      dot > 0 && cleaned.length - dot <= MAX_EXTENSION_LENGTH ? cleaned.slice(dot) : "";
    cleaned = `${Array.from(cleaned.slice(0, MAX_NAME_LENGTH - extension.length))
      .join("")
      .trimEnd()}${extension}`;
  }
  if (!cleaned || WINDOWS_RESERVED.test(cleaned.replace(/\..*$/, ""))) {
    return cleaned ? `_${cleaned}` : "download";
  }
  return cleaned;
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** `attachment` with an ASCII fallback name and the full UTF-8 one for browsers that read it. */
export function attachmentDisposition(name: string): string {
  const safe = safeDownloadName(name);
  const ascii = safe.replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeRfc5987(safe)}`;
}

/**
 * What a shared file's download carries. It is always a download of opaque bytes, never a page:
 * a shared HTML or SVG file must not run on the app's origin, where a signed-in person's session
 * is. The sandbox policy and nosniff back that up for a client that ignores `attachment`.
 */
export function sharedFileHeaders(file: { name: string; size: number }): Record<string, string> {
  return {
    "content-type": "application/octet-stream",
    "content-disposition": attachmentDisposition(file.name),
    "content-length": String(file.size),
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
    "cross-origin-resource-policy": "same-origin",
    "cache-control": "private, no-store",
    "x-robots-tag": "noindex, nofollow",
    "referrer-policy": "no-referrer",
  };
}
