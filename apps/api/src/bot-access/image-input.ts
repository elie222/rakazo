import type { SafeWebFetchOptions } from "@rakazo/adapters";
import { detectImageMimeType, fetchSafeWebBytes } from "@rakazo/adapters";
import { ATTACHMENT_MAX_BYTES, attachmentSizeLabel } from "@rakazo/contracts";
import { AttachmentValidationError, ClientError, decodeAttachmentBase64 } from "@rakazo/core";

const IMAGE_DATA_URL = /^data:image\/[\w.+-]+;base64,/i;

/** The bytes of an image a request carries: a base64 data URL, or a public HTTPS address. */
export async function readImageInput(
  url: string,
  maxBytes = ATTACHMENT_MAX_BYTES,
  /** The safe fetch's own seams, so tests reach no network. */
  egress?: Pick<SafeWebFetchOptions, "fetch" | "resolveHostname">,
) {
  const dataPrefix = IMAGE_DATA_URL.exec(url)?.[0];
  const bytes = dataPrefix
    ? decodeImage(url.slice(dataPrefix.length), maxBytes)
    : await fetchImage(url, maxBytes, egress);
  // The bytes decide the type, whatever the caller or a server declared.
  const mimeType = detectImageMimeType(bytes);
  if (!mimeType) throw new ClientError("BAD_REQUEST", "images: use a JPEG, PNG, WebP or GIF image");
  return { mimeType, contentBase64: Buffer.from(bytes).toString("base64") };
}

function decodeImage(base64: string, maxBytes: number) {
  try {
    return decodeAttachmentBase64(base64, maxBytes);
  } catch (error) {
    if (error instanceof AttachmentValidationError)
      throw new ClientError("BAD_REQUEST", `images: ${error.message}`);
    throw error;
  }
}

async function fetchImage(
  url: string,
  maxBytes: number,
  egress?: Pick<SafeWebFetchOptions, "fetch" | "resolveHostname">,
) {
  if (URL.parse(url)?.protocol !== "https:")
    throw new ClientError("BAD_REQUEST", "images: use an https:// address or a base64 data URL");
  try {
    const image = await fetchSafeWebBytes(url, {
      ...egress,
      maxBytes,
      allowedPorts: [443],
      allowRedirect: (next) => next.protocol === "https:",
    });
    return image.body;
  } catch {
    // One answer for every failure, so a caller cannot use it to probe the server's network.
    throw new ClientError(
      "BAD_REQUEST",
      `images: an address could not be fetched. It must be public and at most ${attachmentSizeLabel(maxBytes)}`,
    );
  }
}
