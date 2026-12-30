import { cancelResponseBody, deadlineSignal, readResponseWithin } from "@rakazo/core";
import type { LocalServiceConnection } from "../network/local-service-endpoint.js";
import { fetchLocalService } from "../network/local-service-endpoint.js";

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
    // Never wait for the stream to close, and never let its cleanup cost the result.
    cancelResponseBody(response);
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

type MemoryServiceResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string; accountRefused?: true; status?: number };

/**
 * Sends a JSON request to a cloud or self-hosted memory service and maps transport, parse,
 * 404-allowed, and status failures into a uniform `{ ok, value | error }` result.
 */
export async function memoryServiceRequest(options: {
  config: LocalServiceConnection & { apiKey: string };
  cloudBaseUrl: string;
  path: string;
  method?: "GET" | "POST" | "DELETE";
  body?: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
  readJson?: boolean;
  service: string;
  allowNotFound?: boolean;
  accountRefusedStatuses?: ReadonlySet<number>;
  reportStatus?: boolean;
}): Promise<MemoryServiceResult> {
  const method = options.method ?? "POST";
  const result = await memoryHttpRequest({
    url: `${options.config.baseUrl.replace(/\/+$/, "")}${options.path}`,
    method,
    apiKey: options.config.apiKey,
    body: method === "POST" ? options.body : undefined,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    readJson: options.readJson,
    service: options.service,
    fetch: (url, init) =>
      options.config.baseUrl === options.cloudBaseUrl
        ? (options.config.fetch ?? fetch)(url, init)
        : fetchLocalService(options.config, url, init),
  });
  if (result.ok) return { ok: true, value: result.data };
  if (result.status === undefined) {
    return {
      ok: false,
      error: result.read
        ? `${options.service} returned an unreadable response.`
        : `${options.service} is unreachable or the request timed out.`,
    };
  }
  if (result.status === 404 && options.allowNotFound) return { ok: true, value: null };
  return {
    ok: false,
    error: `${options.service} request failed: ${result.status}`,
    ...(options.accountRefusedStatuses?.has(result.status)
      ? { accountRefused: true as const }
      : {}),
    ...(options.reportStatus ? { status: result.status } : {}),
  };
}
