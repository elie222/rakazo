// Relative: the website's edge functions load this file and cannot resolve @rakazo/core.
import { deadlineSignal, withAbort } from "./async.js";

/** The largest RPC response the mobile client reads; the server refuses work that would be larger. */
export const MAX_RPC_RESPONSE_BYTES = 16 * 1024 * 1024;

/** A response refused for being over its byte budget. The message says whose response it was. */
export class ResponseTooLargeError extends Error {
  constructor(message = "Response is too large", options?: ErrorOptions) {
    super(message, options);
    this.name = "ResponseTooLargeError";
  }
}

export class ResponseBodyTooLargeError extends ResponseTooLargeError {
  constructor(maxBytes: number) {
    super(`Response body exceeds ${maxBytes} bytes`);
    this.name = "ResponseBodyTooLargeError";
  }
}

type StreamReadOptions = {
  maxBytes: number;
  read: <T>(operation: () => Promise<T>) => Promise<T>;
  tooLarge?: () => Error;
  onTruncate?: () => void;
  preallocate?: number;
};

async function readStream(
  body: ReadableStream<Uint8Array>,
  options: StreamReadOptions,
): Promise<Uint8Array> {
  const { maxBytes, read, tooLarge, onTruncate, preallocate } = options;
  const reader = body.getReader();
  let buffer = preallocate !== undefined && !onTruncate ? new Uint8Array(preallocate) : null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await read(() => reader.read());
      if (done) break;
      if (!value?.byteLength) continue;
      if (total + value.byteLength > maxBytes) {
        if (onTruncate) {
          const remaining = maxBytes - total;
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            total += remaining;
          }
          onTruncate();
          cancelReader(reader);
          break;
        }
        throw tooLarge ? tooLarge() : new ResponseTooLargeError();
      }
      if (buffer && total + value.byteLength <= buffer.byteLength) {
        buffer.set(value, total);
      } else {
        if (buffer) {
          chunks.push(buffer.subarray(0, total));
          buffer = null;
        }
        chunks.push(value);
      }
      total += value.byteLength;
    }
  } catch (error) {
    cancelReader(reader);
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already cancelled or released.
    }
  }

  if (buffer) return buffer.subarray(0, total);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Read a response within a byte budget, releasing failed streams without waiting for cancellation.
 * Callers own header validation and wrap lazy read operations in their request deadline.
 */
export function readBoundedResponseBytes(
  response: Response,
  options: {
    maxBytes: number;
    tooLargeMessage: string;
    read: <T>(operation: () => Promise<T>) => Promise<T>;
  },
): Promise<Uint8Array> {
  const { maxBytes, tooLargeMessage, read } = options;
  if (!response.body) {
    return read(() => response.arrayBuffer()).then((buffer) => {
      if (buffer.byteLength > maxBytes) throw new ResponseTooLargeError(tooLargeMessage);
      return new Uint8Array(buffer);
    });
  }
  return readStream(response.body, {
    maxBytes,
    read,
    tooLarge: () => new ResponseTooLargeError(tooLargeMessage),
  });
}

type ReadWithinOptions = { maxBytes: number; tooLargeMessage?: string; signal?: AbortSignal };

/**
 * Read a response within a byte budget, refusing an oversized declared length before reading and
 * rejecting as soon as `signal` aborts.
 */
export function readResponseWithin(
  response: Response,
  options: ReadWithinOptions,
): Promise<Uint8Array> {
  const { maxBytes, tooLargeMessage = "Response is too large", signal } = options;
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelResponseBody(response);
    return Promise.reject(new ResponseTooLargeError(tooLargeMessage));
  }
  if (signal?.aborted) {
    cancelResponseBody(response);
    return Promise.reject(abortReason(signal));
  }
  return readBoundedResponseBytes(response, {
    maxBytes,
    tooLargeMessage,
    read: signal ? (operation) => withAbort(operation(), signal) : (operation) => operation(),
  });
}

/** Read a UTF-8 response body within a byte budget, refusing oversized bodies and honoring abort. */
export async function readResponseTextWithin(
  response: Response,
  options: ReadWithinOptions,
): Promise<string> {
  return new TextDecoder().decode(await readResponseWithin(response, options));
}

/** Read at most `maxBytes` of a response body and cancel the rest unread. */
export async function readResponsePrefix(
  response: Response,
  options: { maxBytes: number; signal?: AbortSignal },
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const { maxBytes, signal } = options;
  if (signal?.aborted) {
    cancelResponseBody(response);
    throw abortReason(signal);
  }
  const read = signal
    ? <T>(operation: () => Promise<T>) => withAbort(operation(), signal)
    : <T>(operation: () => Promise<T>) => operation();
  if (!response.body) {
    const buffer = await read(() => response.arrayBuffer());
    const bytes = new Uint8Array(buffer);
    return bytes.byteLength > maxBytes
      ? { bytes: bytes.slice(0, maxBytes), truncated: true }
      : { bytes, truncated: false };
  }
  let truncated = false;
  const bytes = await readStream(response.body, {
    maxBytes,
    read,
    onTruncate: () => {
      truncated = true;
    },
  });
  return { bytes, truncated };
}

/**
 * Read at most `maxBytes` of a UTF-8 response body and cancel the rest unread.
 * An incomplete multi-byte character split at the byte boundary is omitted rather than replaced.
 */
export async function readResponseTextPrefix(
  response: Response,
  options: { maxBytes: number; signal?: AbortSignal },
): Promise<{ text: string; truncated: boolean }> {
  const { bytes, truncated } = await readResponsePrefix(response, options);
  return {
    text: new TextDecoder().decode(bytes, { stream: truncated }),
    truncated,
  };
}

export async function readBoundedJsonResponse<T>(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<T> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error("Response body limit must be a positive integer");
  }
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelResponseBody(response);
    throw new ResponseBodyTooLargeError(maxBytes);
  }
  if (signal?.aborted) {
    cancelResponseBody(response);
    throw abortReason(signal);
  }
  if (!response.body) return JSON.parse("") as T;

  const bytes = await readStream(response.body, {
    maxBytes,
    read: signal
      ? (operation) => withAbort(operation(), signal, "Request aborted")
      : (operation) => operation(),
    tooLarge: () => new ResponseBodyTooLargeError(maxBytes),
  });
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

/**
 * Best-effort error text: the body read within `maxBytes` and `timeoutMs` (or until `signal`
 * aborts), or `""` when it is too large or cannot be read.
 */
export async function readErrorTextWithin(
  response: Response,
  options: { maxBytes: number; timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  try {
    return await readResponseTextWithin(response, {
      maxBytes: options.maxBytes,
      tooLargeMessage: "Error response is too large",
      signal: deadlineSignal(options.timeoutMs, options.signal),
    });
  } catch {
    // Deliberately quiet: the text only adds detail to a failure the caller already reports with
    // the status code, and core has no logger to record why the detail was unreadable.
    return "";
  }
}

/** A JSON object body read with `readResponseWithin`; any other body reads as `{}`. */
export async function readJsonObjectWithin<T extends object>(
  response: Response,
  options: ReadWithinOptions,
): Promise<Partial<T>> {
  const text = await readResponseTextWithin(response, options);
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Partial<T>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Reads a request body as bytes without buffering more than `maxBytes`, returning `null` when
 * the body or a strict `content-length` header exceeds the limit or is malformed.
 */
export async function readRequestBodyBytes(
  request: Request,
  maxBytes: number,
  options: {
    signal?: AbortSignal;
    preallocateFromContentLength?: boolean;
    ignoreContentLength?: boolean;
  } = {},
): Promise<Uint8Array | null> {
  const { signal, preallocateFromContentLength = false, ignoreContentLength = false } = options;
  let preallocate: number | undefined;
  if (!ignoreContentLength) {
    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader !== null) {
      const declared = parseStrictContentLength(contentLengthHeader);
      if (declared === null || declared > maxBytes) {
        cancelResponseBody(request);
        return null;
      }
      if (preallocateFromContentLength) preallocate = declared;
    }
  }
  if (!request.body) return new Uint8Array();
  if (signal?.aborted) {
    cancelResponseBody(request);
    signal.throwIfAborted();
  }
  try {
    return await readStream(request.body, {
      maxBytes,
      read: signal ? (operation) => withAbort(operation(), signal) : (operation) => operation(),
      tooLarge: () => new ResponseTooLargeError("Request body is too large"),
      preallocate,
    });
  } catch (error) {
    if (error instanceof ResponseTooLargeError) return null;
    throw error;
  }
}

/** Reads a request body as UTF-8 text without buffering more than `maxBytes`, or `null` if over. */
export async function readRequestBodyText(
  request: Request,
  maxBytes: number,
  options?: { signal?: AbortSignal; ignoreContentLength?: boolean },
): Promise<string | null> {
  const bytes = await readRequestBodyBytes(request, maxBytes, {
    ...options,
    preallocateFromContentLength: false,
  });
  return bytes === null ? null : new TextDecoder().decode(bytes);
}

export function cancelResponseBody(response: Pick<Response, "body">): void {
  try {
    void Promise.resolve(response.body?.cancel()).catch(() => undefined);
  } catch {
    // Cancellation is best-effort and must not delay the bounded failure.
  }
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    void Promise.resolve(reader.cancel()).catch(() => undefined);
  } catch {
    // Cancellation is best-effort and must not delay the bounded failure.
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Request aborted");
}

function parseStrictContentLength(header: string): number | null {
  if (!/^[0-9]+$/.test(header)) return null;
  const length = Number(header);
  return Number.isSafeInteger(length) ? length : null;
}

/** The server rejected the caller's session; retrying the same request cannot succeed. */
export function isUnauthorizedError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "status" in error && error.status === 401;
}
