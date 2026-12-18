import { withAbort } from "@rakazo/core";

/** Reads a request body without buffering more than maxBytes. */
export async function readBoundedBody(request: Request, maxBytes: number): Promise<string | null> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = parseContentLength(contentLengthHeader);
    if (contentLength === null || contentLength > maxBytes) {
      cancelBody(request.body);
      return null;
    }
  }

  if (!request.body) return "";

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        cancelBody(reader);
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
    return body + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

/**
 * Reads a request body as bytes without buffering more than maxBytes. A declared length is
 * allocated before any byte arrives, so call this only after the caller is authenticated,
 * unless `preallocateFromContentLength` is false: a caller that must read the body first (a
 * signed webhook) says so and gets the chunk-joined path instead.
 */
export async function readBoundedBytes(
  request: Request,
  maxBytes: number,
  signal?: AbortSignal,
  options: { preallocateFromContentLength?: boolean } = {},
): Promise<Uint8Array | null> {
  const contentLengthHeader = request.headers.get("content-length");
  let declared: number | null = null;
  if (contentLengthHeader !== null) {
    const contentLength = parseContentLength(contentLengthHeader);
    if (contentLength === null || contentLength > maxBytes) {
      cancelBody(request.body);
      return null;
    }
    if (options.preallocateFromContentLength !== false) declared = contentLength;
  }

  if (!request.body) return new Uint8Array();
  if (signal?.aborted) {
    cancelBody(request.body);
    signal.throwIfAborted();
  }

  const reader = request.body.getReader();
  // With a declared length the bytes land in one buffer; otherwise chunks are joined once at the end.
  let body = declared === null ? null : new Uint8Array(declared);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const read = reader.read();
      const { done, value } = await (signal ? withAbort(read, signal) : read);
      if (done) break;
      if (bytes + value.byteLength > maxBytes) {
        cancelBody(reader);
        return null;
      }
      if (body && bytes + value.byteLength <= body.byteLength) body.set(value, bytes);
      else {
        // A body longer than it declared: keep what came so far and finish as chunks.
        if (body) chunks.push(body.subarray(0, bytes));
        body = null;
        chunks.push(value);
      }
      bytes += value.byteLength;
    }
  } catch (error) {
    if (signal?.aborted) cancelBody(reader);
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (body) return body.subarray(0, bytes);
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

/** Best-effort body/reader cancel; must not delay a rejection response. */
export function cancelBody(body: { cancel(): Promise<void> } | null): void {
  try {
    void body?.cancel().catch(() => undefined);
  } catch {
    // Ignore cancel failures.
  }
}

export function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function parseContentLength(header: string): number | null {
  if (!/^[0-9]+$/.test(header)) return null;
  const length = Number(header);
  return Number.isSafeInteger(length) ? length : null;
}
