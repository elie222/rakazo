import { lookup } from "node:dns/promises";
import { MIMEType } from "node:util";
import { isBlockedHostname, isNonPublicAddress } from "@rakazo/contracts";
import {
  parseRetryAfter,
  ResponseTooLargeError,
  readBoundedResponseBytes,
  readResponsePrefix,
  withAbort,
} from "@rakazo/core";
import type { Dispatcher } from "undici";
import type { ResolvedAddress, ResolveHostname } from "../network/network-address.js";
import {
  egressRefused,
  privateAddressReason,
  withPinnedDnsLookup,
} from "../network/network-address.js";
import { createCheckedProxyDispatcher } from "../network/proxy-dispatcher.js";
import { dispatcherFetch, fetchPairedWithDispatcher } from "../network/undici-fetch.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEFAULT_USER_AGENT = "Rakazo/0.1 (+https://github.com/elie222/rakazo)";

export class WebHttpError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number | undefined,
  ) {
    super(`Request failed: HTTP ${status}`);
    this.name = "WebHttpError";
  }
}

export type { ResolveHostname } from "../network/network-address.js";

export interface SafeWebFetchOptions {
  fetch?: typeof globalThis.fetch;
  resolveHostname?: ResolveHostname;
  timeoutMs?: number;
  maxBytes?: number;
  userAgent?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  maxRedirects?: number;
  /** Keep the first `maxBytes` of a longer body instead of rejecting it. */
  truncate?: boolean;
  /** Refuse any hop, redirects included, whose port is not listed. */
  allowedPorts?: readonly number[];
  /** Whether a redirect may be followed to this address; a refused one is a refused destination. */
  allowRedirect?: (next: URL) => boolean;
  /**
   * Test seam for dispatcher teardown. Defaults to `dispatcher.close()`.
   * Always raced against the shared operation deadline.
   */
  cleanup?: () => Promise<void>;
  /**
   * Test seam for force-teardown after cleanup. Defaults to `dispatcher.destroy()`.
   * Invoked without awaiting so a hanging destroy cannot extend the deadline.
   * May return a Promise (`dispatcher.destroy()` does); rejections are swallowed.
   */
  destroy?: () => void | Promise<void>;
}

const defaultResolveHostname: ResolveHostname = (hostname) =>
  lookup(hostname, { all: true, verbatim: true });

const SHARED_LOOKUP_MS = 30_000;

/**
 * One lookup per host for a burst of reads: a running or recent answer is shared, a failure is
 * not kept. It keeps the resolver's answer, never a verdict, so every use is still checked.
 */
export function shareLookups(resolve: ResolveHostname = defaultResolveHostname): ResolveHostname {
  const answers = new Map<string, ReturnType<ResolveHostname>>();
  return (hostname) => {
    const shared = answers.get(hostname);
    if (shared) return shared;
    const answer = resolve(hostname);
    const forget = () => {
      if (answers.get(hostname) === answer) answers.delete(hostname);
    };
    answers.set(hostname, answer);
    answer.catch(forget);
    // Counted from the question, so a lookup that hangs is asked again too.
    setTimeout(forget, SHARED_LOOKUP_MS).unref();
    return answer;
  };
}

export async function assertSafeWebUrl(
  value: string,
  resolve: ResolveHostname = defaultResolveHostname,
  signal?: AbortSignal,
  allowedPorts?: readonly number[],
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("URL is invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http: and https: URLs are allowed");
  }
  if (url.username || url.password) {
    throw new Error("URL must not contain credentials");
  }
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (allowedPorts && !allowedPorts.includes(port)) {
    throw new Error("URL port is not allowed");
  }
  await resolvePublicHost(url.hostname, resolve, signal);
  return url;
}

async function resolvePublicHost(
  host: string,
  resolve: ResolveHostname,
  signal?: AbortSignal,
): Promise<ResolvedAddress[]> {
  const hostname = host.replace(/^\[|\]$/g, "");
  if (isBlockedHostname(hostname)) {
    throw egressRefused(hostname, new Error("URL targets a private or internal host"));
  }
  const addresses = await withAbort(resolve(hostname), signal);
  try {
    assertPublicAddresses(addresses);
  } catch (error) {
    throw egressRefused(hostname, error);
  }
  return addresses;
}

export { isBlockedHostname };

type SafeWebResponse<Body> = {
  url: string;
  status: number;
  body: Body;
  contentType: string | null;
};

export async function fetchSafeWebText(
  url: string,
  options: SafeWebFetchOptions = {},
): Promise<SafeWebResponse<string>> {
  const response = await fetchSafeWebBytes(url, options);
  return { ...response, body: decodeWebText(response.body, response.contentType) };
}

/**
 * Decode a body with the charset its content type names, else the one an HTML page declares in a
 * meta tag, else UTF-8.
 */
export function decodeWebText(body: Uint8Array, contentType: string | null): string {
  let type: MIMEType | undefined;
  try {
    type = contentType ? new MIMEType(contentType) : undefined;
  } catch {
    // A malformed media type names nothing.
  }
  const decoder =
    decoderFor(type?.params.get("charset")) ??
    (type?.essence === "text/html" ? decoderFor(metaCharset(body)) : undefined) ??
    new TextDecoder();
  return decoder.decode(body);
}

/** A decoder for a declared label, or undefined when there is none or it is unknown. */
function decoderFor(label: string | null | undefined) {
  if (!label) return undefined;
  try {
    return new TextDecoder(label);
  } catch {
    return undefined;
  }
}

/** The charset named in a meta tag within the first 1024 bytes, where browsers look for it. */
function metaCharset(body: Uint8Array): string | undefined {
  // A UTF-8 byte order mark outranks the tag.
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return undefined;
  const head = Buffer.from(body.subarray(0, 1024)).toString("latin1");
  // The attribute, or the parameter of a content type: never one inside an address.
  const label = /<meta\s(?:[^>]*?[\s;"'])?charset\s*=\s*["']?\s*([\w:.-]+)/i.exec(head)?.[1];
  // A tag readable as single bytes cannot be in a UTF-16 page.
  return label && !/^utf-?16/i.test(label) ? label : undefined;
}

export async function fetchSafeWebBytes(
  url: string,
  options: SafeWebFetchOptions = {},
): Promise<SafeWebResponse<Uint8Array>> {
  return withSafeEgress(options, ({ baseFetch, resolve, dispatcher, signal }) =>
    followRedirects(url, {
      baseFetch,
      resolve,
      dispatcher,
      maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
      userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
      headers: options.headers,
      signal,
      redirectsRemaining: options.maxRedirects ?? MAX_REDIRECTS,
      truncate: options.truncate ?? false,
      allowedPorts: options.allowedPorts,
      allowRedirect: options.allowRedirect,
    }),
  );
}

export interface SafeHttpResponse {
  url: string;
  status: number;
  headers: Headers;
  /** At most `maxBytes`; `truncated` when the body went on. */
  body: Uint8Array;
  truncated: boolean;
}

/**
 * One request with any method. A redirect is returned, never followed, so a body or payment
 * is only ever sent to the URL it was meant for.
 */
export async function fetchSafeHttpRequest(
  url: string,
  request: { method: string; headers?: Record<string, string>; body?: string },
  options: Omit<SafeWebFetchOptions, "headers" | "maxRedirects" | "truncate"> = {},
): Promise<SafeHttpResponse> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  return withSafeEgress(options, async ({ baseFetch, resolve, dispatcher, signal }) => {
    const validated = await assertSafeWebUrl(url, resolve, signal, options.allowedPorts);
    const response = await withAbort(
      baseFetch(validated.href, {
        method: request.method,
        redirect: "manual",
        signal,
        headers: { "user-agent": options.userAgent ?? DEFAULT_USER_AGENT, ...request.headers },
        ...(request.body !== undefined ? { body: request.body } : {}),
        dispatcher,
      } as RequestInit & { dispatcher: Dispatcher }),
      signal,
    );
    const { bytes: body, truncated } = await readResponsePrefix(response, { maxBytes, signal });
    return {
      url: validated.href,
      status: response.status,
      headers: response.headers,
      body,
      truncated,
    };
  });
}

/**
 * A fetch for one long-lived client. Every connection must reach a public address,
 * checked as it opens, and redirects are refused.
 */
export function createPublicOnlyFetch(
  resolve: ResolveHostname = defaultResolveHostname,
  baseFetch?: typeof globalThis.fetch,
): typeof globalThis.fetch {
  const fetch = fetchPairedWithDispatcher(baseFetch);
  if (fetch !== dispatcherFetch) {
    // An injected transport has no checked dispatcher. Pin the validated answers for it.
    return (async (input: string | URL, init?: RequestInit) => {
      const { hostname } = new URL(input);
      const addresses = await resolvePublicHost(hostname, resolve, init?.signal ?? undefined);
      return withPinnedDnsLookup(hostname, addresses, () =>
        fetch(input, { ...init, redirect: "error" }),
      );
    }) as typeof globalThis.fetch;
  }
  const dispatcher = createCheckedProxyDispatcher(resolve, assertPublicDestination);
  return ((input: string | URL, init?: RequestInit) => {
    const hostname = new URL(input).hostname.replace(/^\[|\]$/g, "");
    // An IP literal never reaches the dispatcher's lookup.
    if (isBlockedHostname(hostname)) {
      throw egressRefused(hostname, new Error("URL targets a private or internal host"));
    }
    return dispatcherFetch(input, { ...init, redirect: "error", dispatcher } as RequestInit);
  }) as typeof globalThis.fetch;
}

function assertPublicDestination(addresses: ResolvedAddress[], hostname: string): void {
  if (isBlockedHostname(hostname)) throw new Error("URL targets a private or internal host");
  assertPublicAddresses(addresses);
}

async function withSafeEgress<T>(
  options: SafeWebFetchOptions,
  run: (egress: {
    baseFetch: typeof globalThis.fetch;
    resolve: ResolveHostname;
    dispatcher: Dispatcher;
    signal: AbortSignal;
  }) => Promise<T>,
): Promise<T> {
  const resolve = options.resolveHostname ?? defaultResolveHostname;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const baseFetch = fetchPairedWithDispatcher(options.fetch);
  const dispatcher = createCheckedProxyDispatcher(resolve, assertPublicDestination);
  // One deadline for the whole redirect chain + body read + cleanup, not per hop.
  const signal = combineSignals(options.signal, AbortSignal.timeout(timeoutMs));
  const cleanup =
    options.cleanup ??
    (() =>
      dispatcher.close().then(
        () => undefined,
        () => undefined,
      ));
  const destroy = options.destroy ?? (() => dispatcher.destroy());

  try {
    return await run({ baseFetch, resolve, dispatcher, signal });
  } finally {
    // Race graceful close against the shared deadline. Do not wait unbounded on close().
    await withAbort(cleanup(), signal).catch(() => undefined);
    // If the deadline aborted (close hung or already timed out), force-destroy
    // without awaiting so sockets/FDs cannot leak past the timeout.
    // Agent.destroy() returns a Promise — swallow async rejection (sync try/catch cannot).
    if (signal.aborted) {
      try {
        void Promise.resolve(destroy()).catch(() => undefined);
      } catch {
        // sync throw from destroy seam
      }
    }
  }
}

async function followRedirects(
  rawUrl: string,
  state: {
    baseFetch: typeof globalThis.fetch;
    resolve: ResolveHostname;
    dispatcher: Dispatcher;
    maxBytes: number;
    userAgent: string;
    headers?: Record<string, string>;
    signal: AbortSignal;
    redirectsRemaining: number;
    truncate: boolean;
    allowedPorts?: readonly number[];
    allowRedirect?: (next: URL) => boolean;
  },
): Promise<SafeWebResponse<Uint8Array>> {
  if (state.signal.aborted) {
    throw abortError(state.signal);
  }
  const validated = await assertSafeWebUrl(rawUrl, state.resolve, state.signal, state.allowedPorts);
  // Race fetch against the deadline — injected fetch may ignore init.signal.
  const response = await withAbort(
    state.baseFetch(validated.href, {
      method: "GET",
      redirect: "manual",
      signal: state.signal,
      headers: {
        "user-agent": state.userAgent,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5",
        ...state.headers,
      },
      dispatcher: state.dispatcher,
    } as RequestInit & { dispatcher: Dispatcher }),
    state.signal,
  );

  if (response.status >= 300 && response.status < 400) {
    if (state.redirectsRemaining <= 0) {
      await cancelResponseBody(response, state.signal);
      throw new Error("Too many redirects");
    }
    const location = response.headers.get("location");
    if (!location) {
      await cancelResponseBody(response, state.signal);
      throw new Error("Redirect missing Location header");
    }
    const next = new URL(location, validated.href);
    if (state.allowRedirect && !state.allowRedirect(next)) {
      await cancelResponseBody(response, state.signal);
      // The message never names the address: it can carry a token.
      throw egressRefused(next.hostname, new Error("Redirect leaves the allowed site"));
    }
    const headers = next.origin === validated.origin ? state.headers : undefined;
    // Release this hop before following — do not leave the body open across recursion.
    await cancelResponseBody(response, state.signal);
    return followRedirects(next.href, {
      ...state,
      headers,
      redirectsRemaining: state.redirectsRemaining - 1,
    });
  }

  if (!response.ok) {
    await cancelResponseBody(response, state.signal);
    throw new WebHttpError(response.status, parseRetryAfter(response.headers.get("retry-after")));
  }

  const contentLength = response.headers.get("content-length");
  if (!state.truncate && contentLength && Number(contentLength) > state.maxBytes) {
    await cancelResponseBody(response, state.signal);
    throw new ResponseTooLargeError();
  }

  const body = state.truncate
    ? (await readResponsePrefix(response, { maxBytes: state.maxBytes, signal: state.signal })).bytes
    : await readBodyCapped(response, state.maxBytes, state.signal);

  return {
    url: validated.href,
    status: response.status,
    body,
    contentType: response.headers.get("content-type"),
  };
}

async function cancelResponseBody(response: Response, signal: AbortSignal): Promise<void> {
  const cancel = response.body?.cancel() ?? Promise.resolve();
  // A hanging cancel must not outlive the shared deadline.
  await withAbort(
    cancel.catch(() => undefined),
    signal,
  ).catch(() => undefined);
}

/** Read the body as a stream and abort once maxBytes is exceeded (DoS guard). */
export async function readBodyCapped(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return readBoundedResponseBytes(response, {
    maxBytes,
    tooLargeMessage: "Response is too large",
    read: (operation) => {
      if (response.body && signal?.aborted) throw abortError(signal);
      return withAbort(operation(), signal);
    },
  });
}

function assertPublicAddresses(addresses: ResolvedAddress[]): void {
  if (addresses.length === 0 || addresses.some((entry) => isNonPublicAddress(entry.address))) {
    throw new Error(`URL ${privateAddressReason(addresses)}`);
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Request timed out");
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal {
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (active.length === 0) return new AbortController().signal;
  if (active.length === 1) return active[0]!;
  return AbortSignal.any(active);
}
