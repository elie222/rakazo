import { ipVersion, normalizeHost } from "@rakazo/contracts";
import { cancelResponseBody } from "@rakazo/core";
import { isPublicSuffix } from "@rakazo/core/egress";

const MAX_SAFE_REDIRECTS = 5;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export interface SafeRedirectOptions {
  maxRedirects?: number;
  /** Called on each redirect target before it is fetched; throwing refuses the hop. */
  validateTarget?: (nextUrl: URL) => void;
}

interface SafeRedirectRequest {
  method: string;
  headers: Headers;
  body?: BodyInit | null;
}

export class ConnectorRedirectError extends Error {
  constructor(message = "Connector redirects are not allowed") {
    super(message);
    this.name = "ConnectorRedirectError";
  }
}

function stripWww(hostname: string): string {
  return hostname.startsWith("www.") ? hostname.slice(4) : hostname;
}

/** Same HTTPS origin, or an apex <-> www pair on the same non-public-suffix domain and port. */
function isSameCanonicalHttpsHost(from: URL, to: URL): boolean {
  if (from.protocol !== "https:" || to.protocol !== "https:" || from.port !== to.port) {
    return false;
  }
  const fromHost = normalizeHost(from.hostname);
  const toHost = normalizeHost(to.hostname);
  if (fromHost === toHost) return true;
  const apex = stripWww(fromHost);
  if (apex !== stripWww(toHost)) return false;
  if (!apex.includes(".") || ipVersion(apex) !== 0 || isPublicSuffix(apex)) return false;
  return true;
}

/**
 * Validate a 3xx redirect hop and produce the next request, always releasing the 3xx body.
 * Only same-origin and HTTPS apex <-> www redirects are followed so neither credentials nor
 * OAuth discovery can be diverted to another host.
 */
function resolveSafeRedirect(
  currentUrl: URL,
  response: Response,
  request: SafeRedirectRequest,
): SafeRedirectRequest & { url: URL } {
  cancelResponseBody(response);
  if (!REDIRECT_STATUSES.has(response.status)) {
    throw new ConnectorRedirectError();
  }
  const location = response.headers.get("location");
  if (!location) {
    throw new ConnectorRedirectError();
  }
  let nextUrl: URL;
  try {
    nextUrl = new URL(location, currentUrl);
  } catch {
    throw new ConnectorRedirectError();
  }
  if (currentUrl.protocol === "https:" && nextUrl.protocol !== "https:") {
    throw new ConnectorRedirectError("Connector redirect from HTTPS to HTTP is not allowed");
  }
  const sameSite =
    nextUrl.origin === currentUrl.origin || isSameCanonicalHttpsHost(currentUrl, nextUrl);
  if (!sameSite) {
    throw new ConnectorRedirectError(
      `Connector redirect to ${nextUrl.origin} is not allowed; configure the final HTTPS URL explicitly`,
    );
  }
  const nextHeaders = new Headers(request.headers);
  nextHeaders.delete("host");
  let method = request.method.toUpperCase();
  let body = request.body;
  if (
    response.status === 303 ||
    ((response.status === 301 || response.status === 302) && method === "POST")
  ) {
    method = "GET";
    body = undefined;
    nextHeaders.delete("content-type");
    nextHeaders.delete("content-length");
  } else if (body instanceof ReadableStream) {
    throw new ConnectorRedirectError();
  }
  return { url: nextUrl, method, headers: nextHeaders, body };
}

/** Run a single-hop sender across safe redirects when enabled, or reject 3xx when disabled. */
export async function sendWithSafeRedirects(
  input: string,
  init: RequestInit | undefined,
  redirectPolicy: SafeRedirectOptions | "manual" | undefined,
  sendHop: (
    target: string,
    init: RequestInit,
    firstHop: boolean,
  ) => Promise<{ url: URL; response: Response }>,
): Promise<Response> {
  const maxRedirects =
    redirectPolicy === "manual" ? 0 : (redirectPolicy?.maxRedirects ?? MAX_SAFE_REDIRECTS);
  let currentTarget = input;
  let currentInit: RequestInit = { ...init, redirect: "manual" as const };
  for (let redirects = 0; ; redirects += 1) {
    const { url, response } = await sendHop(currentTarget, currentInit, redirects === 0);
    if (redirectPolicy === "manual" || response.status < 300 || response.status >= 400)
      return response;
    if (!redirectPolicy) {
      cancelResponseBody(response);
      throw new ConnectorRedirectError();
    }
    if (redirects >= maxRedirects) {
      cancelResponseBody(response);
      throw new ConnectorRedirectError("Too many connector redirects");
    }
    const next = resolveSafeRedirect(url, response, {
      method: currentInit.method ?? "GET",
      headers: new Headers(currentInit.headers),
      body: currentInit.body,
    });
    redirectPolicy.validateTarget?.(next.url);
    currentTarget = next.url.href;
    currentInit = {
      ...currentInit,
      method: next.method,
      headers: next.headers,
      body: next.body,
      redirect: "manual" as const,
    };
  }
}
