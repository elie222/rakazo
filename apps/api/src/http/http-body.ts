import { readRequestBodyBytes, readRequestBodyText } from "@rakazo/core";

/** Reads a request body without buffering more than maxBytes. */
export function readBoundedBody(request: Request, maxBytes: number): Promise<string | null> {
  return readRequestBodyText(request, maxBytes);
}

/**
 * Reads a request body as bytes without buffering more than maxBytes. A declared length is
 * allocated before any byte arrives, so call this only after the caller is authenticated,
 * unless `preallocateFromContentLength` is false: a caller that must read the body first (a
 * signed webhook) says so and gets the chunk-joined path instead.
 */
export function readBoundedBytes(
  request: Request,
  maxBytes: number,
  signal?: AbortSignal,
  options: { preallocateFromContentLength?: boolean } = {},
): Promise<Uint8Array | null> {
  return readRequestBodyBytes(request, maxBytes, {
    signal,
    preallocateFromContentLength: options.preallocateFromContentLength !== false,
  });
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
