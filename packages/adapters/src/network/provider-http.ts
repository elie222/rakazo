import {
  cancelResponseBody,
  deadlineSignal,
  parseRetryAfter,
  readResponseTextWithin,
} from "@rakazo/core";

const DEFAULT_PROVIDER_HTTP_MAX_BYTES = 1_000_000;

/** Non-2xx response from an upstream provider HTTP call, with parsed Retry-After when present. */
export class ProviderHttpError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number | undefined,
    readonly bodyText: string,
    message = `Provider request failed (${status})`,
  ) {
    super(message);
    this.name = "ProviderHttpError";
  }
}

type ProviderHttpOptions = {
  url: string;
  method?: string;
  /** Sent as `Authorization: Bearer <token>` unless `Authorization` is already in `headers`. */
  bearerToken?: string;
  headers?: HeadersInit;
  /** JSON-serialized when defined; sets `Content-Type: application/json` unless already present. */
  body?: unknown;
  /** Pre-serialized request body passed through to `fetch` as-is. */
  rawBody?: BodyInit | null;
  /** Request timeout joined with `signal` via `deadlineSignal`. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Defaults to `"error"` so provider credentials cannot be forwarded across a redirect. */
  redirect?: RequestRedirect;
  /** Maximum response bytes when reading an error or JSON body. Defaults to 1 MB. */
  maxBytes?: number;
  tooLargeMessage?: string;
  /** Read the bounded error body into `ProviderHttpError.bodyText` instead of cancelling unread. */
  readErrorBody?: boolean;
  /** Non-2xx status codes that return the `Response` instead of throwing `ProviderHttpError`. */
  allowStatuses?: readonly number[];
  /** Invoked before status checking (for example, to drop a cached token on HTTP 401). */
  onResponse?: (response: Response) => void;
  fetch?: typeof globalThis.fetch;
};

type ProviderHttpJsonOptions<T> = ProviderHttpOptions & {
  /** Value returned on HTTP 204 or an empty body instead of calling `JSON.parse("")`. */
  emptyValue?: T;
};

function resolveSignal(options: Pick<ProviderHttpOptions, "timeoutMs" | "signal">) {
  return options.timeoutMs !== undefined
    ? deadlineSignal(options.timeoutMs, options.signal)
    : options.signal;
}

/**
 * Send one HTTP request to an external provider with shared deadline handling, redirect rejection,
 * optional Bearer auth, unread body cancellation, and typed `ProviderHttpError` (with Retry-After).
 */
export async function providerHttp(options: ProviderHttpOptions): Promise<Response> {
  const signal = resolveSignal(options);
  return sendProviderHttp(options, signal);
}

function buildHeaders(
  options: Pick<ProviderHttpOptions, "headers" | "bearerToken" | "body" | "rawBody">,
): Record<string, string> {
  const headers: Record<string, string> = {};
  let hasAuth = false;
  let hasContentType = false;
  const add = (key: string, value: string) => {
    const lower = key.toLowerCase();
    if (lower === "authorization") hasAuth = true;
    if (lower === "content-type") hasContentType = true;
    headers[key] = value;
  };
  if (options.headers) {
    if (options.headers instanceof Headers) {
      options.headers.forEach((value, key) => {
        add(key, value);
      });
    } else if (Array.isArray(options.headers)) {
      for (const [key, value] of options.headers) add(key, value);
    } else {
      for (const [key, value] of Object.entries(options.headers)) {
        if (value !== undefined) add(key, value);
      }
    }
  }
  if (options.bearerToken && !hasAuth) headers.authorization = `Bearer ${options.bearerToken}`;
  if (options.rawBody === undefined && options.body !== undefined && !hasContentType) {
    headers["content-type"] = "application/json";
  }
  return headers;
}

async function sendProviderHttp(
  options: ProviderHttpOptions,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const headers = buildHeaders(options);
  const body: BodyInit | null | undefined =
    options.rawBody !== undefined
      ? options.rawBody
      : options.body !== undefined
        ? JSON.stringify(options.body)
        : undefined;

  const response = await (options.fetch ?? globalThis.fetch)(options.url, {
    method: options.method ?? "GET",
    headers,
    ...(body !== undefined ? { body } : {}),
    redirect: options.redirect ?? "error",
    ...(signal ? { signal } : {}),
  });
  options.onResponse?.(response);

  if (!response.ok && !options.allowStatuses?.includes(response.status)) {
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    let bodyText = "";
    if (options.readErrorBody) {
      bodyText = await readResponseTextWithin(response, {
        maxBytes: options.maxBytes ?? DEFAULT_PROVIDER_HTTP_MAX_BYTES,
        tooLargeMessage: options.tooLargeMessage,
        signal,
      });
    } else {
      cancelResponseBody(response);
    }
    throw new ProviderHttpError(response.status, retryAfterMs, bodyText);
  }
  return response;
}

/**
 * Send one provider HTTP request and parse its bounded UTF-8 JSON response under the same deadline.
 */
export async function providerHttpJson<T = unknown>(
  options: ProviderHttpJsonOptions<T>,
): Promise<T> {
  const signal = resolveSignal(options);
  const response = await sendProviderHttp(options, signal);
  if (response.status === 204) {
    cancelResponseBody(response);
    return options.emptyValue as T;
  }
  const text = await readResponseTextWithin(response, {
    maxBytes: options.maxBytes ?? DEFAULT_PROVIDER_HTTP_MAX_BYTES,
    tooLargeMessage: options.tooLargeMessage,
    signal,
  });
  if (!text && "emptyValue" in options) return options.emptyValue as T;
  return JSON.parse(text) as T;
}
