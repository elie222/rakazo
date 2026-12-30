import type { FileUrlResponse } from "@boatdev/sdk";

/**
 * Boat's file capability URLs are secrets. Confine them to Boat's sandbox hosts; callers never
 * forward API credentials, follow redirects, or expose transport errors containing them.
 */
export function signedFileUrl(
  signed: FileUrlResponse,
  direction: "upload" | "download",
  filePath: string,
): URL {
  const invalid = () => new Error(`Boat returned an invalid file ${direction} URL`);
  let url: URL;
  try {
    url = new URL(signed.url);
  } catch {
    throw invalid();
  }
  if (
    !signed.ok ||
    signed.type !== `file.${direction}_url` ||
    signed.method !== (direction === "upload" ? "PUT" : "GET") ||
    signed.path !== filePath ||
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".on.boat.dev") ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    url.hash
  )
    throw invalid();
  return url;
}
