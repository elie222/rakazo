import { deadlineSignal, readResponseWithin, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";

export const MAX_MEMORY_RESPONSE_BYTES = 1024 * 1024;

export type MemoryHttpResult =
  | { ok: true; status: number; data: unknown }
  /** The server answered with a non-2xx status. */
  | { ok: false; status: number }
  /** The request could not be sent or its reply could not be read; `read` says which. */
  | { ok: false; status?: undefined; read: boolean; error: unknown };

/**
 * One bounded JSON request to a memory service. The caller's signal and the timeout both cancel
 * it, redirects fail, an unread body is released, and every failure comes back as a value.
 */
export async function memoryHttpRequest(options: {
  url: string;
  method: "GET" | "POST" | "DELETE";
  /** Sent as a bearer token unless empty. */
  apiKey?: string;
  headers?: Record<string, string>;
  /** Sent as JSON when defined. */
  body?: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Parse a successful reply as JSON; otherwise `data` is undefined. */
  readJson?: boolean;
  /** Names the service in the too-large error. */
  service: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<MemoryHttpResult> {
  const signal = deadlineSignal(options.timeoutMs, options.signal);
  const sendsBody = options.body !== undefined;
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(options.url, {
      method: options.method,
      headers: {
        ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
        ...(sendsBody ? { "Content-Type": "application/json" } : {}),
        ...options.headers,
      },
      ...(sendsBody ? { body: JSON.stringify(options.body) } : {}),
      redirect: "error",
      signal,
    });
  } catch (error) {
    return { ok: false, read: false, error };
  }
  if (!response.ok || !options.readJson) {
    // Never wait past the deadline for the stream to close.
    const cancelled = response.body?.cancel();
    if (cancelled) await bestEffort("cancel unread response body", withAbort(cancelled, signal));
    return response.ok
      ? { ok: true, status: response.status, data: undefined }
      : { ok: false, status: response.status };
  }
  try {
    const bytes = await readResponseWithin(response, {
      maxBytes: MAX_MEMORY_RESPONSE_BYTES,
      tooLargeMessage: `${options.service} response is too large.`,
      signal,
    });
    return { ok: true, status: response.status, data: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch (error) {
    return { ok: false, read: true, error };
  }
}
