import type { IntegrationCatalogResult, IntegrationCatalogSurface } from "@rakazo/contracts";
import { deadlineSignal } from "../primitives/async.js";
import { ClientError } from "../primitives/client-error.js";
import {
  cancelResponseBody,
  ResponseTooLargeError,
  readResponseTextWithin,
} from "../primitives/http-response.js";
import { isRecord } from "../primitives/records.js";

export const PUBLIC_INTEGRATION_CATALOG_URL = "https://integrations.sh";

const RESPONSE_LIMIT = 1_000_000;
const SEARCH_LIMIT = 8;
const SURFACE_LIMIT = 24;

/** The catalog did not answer a search usefully; searching again later may work. */
export class IntegrationCatalogUnavailableError extends ClientError {
  constructor(message = "Integration catalog search failed", options?: ErrorOptions) {
    super("SERVICE_UNAVAILABLE", message, "SERVICE_UNAVAILABLE", options);
    this.name = "IntegrationCatalogUnavailableError";
  }
}

/**
 * Fetches a bounded JSON search response without following redirects, mapping transport, HTTP,
 * redirect, size, and JSON errors through the caller's unavailable error constructor.
 */
export async function fetchDirectorySearchJson(input: {
  url: URL;
  signal: AbortSignal;
  fetch?: typeof globalThis.fetch;
  maxBytes: number;
  label: string;
  unavailableError: (message?: string, options?: ErrorOptions) => Error;
  timeoutMs?: number;
}): Promise<unknown> {
  let response: Response;
  try {
    response = await (input.fetch ?? globalThis.fetch)(input.url, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: deadlineSignal(input.timeoutMs ?? 5_000, input.signal),
    });
  } catch (error) {
    if (input.signal.aborted) throw error;
    throw input.unavailableError(undefined, { cause: error });
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    cancelResponseBody(response);
    throw input.unavailableError(`${input.label} redirects are not allowed`);
  }
  if (!response.ok) {
    cancelResponseBody(response);
    throw input.unavailableError(`${input.label} returned HTTP ${response.status}`);
  }
  let body: string;
  try {
    body = await readResponseTextWithin(response, {
      maxBytes: input.maxBytes,
      tooLargeMessage: `${input.label} response is too large`,
      signal: input.signal,
    });
  } catch (error) {
    if (error instanceof ResponseTooLargeError) {
      throw input.unavailableError(error.message);
    }
    if (input.signal.aborted) throw error;
    throw input.unavailableError(undefined, { cause: error });
  }
  try {
    return JSON.parse(body);
  } catch (error) {
    throw input.unavailableError(`${input.label} returned an invalid response`, { cause: error });
  }
}

export async function searchIntegrationCatalog(input: {
  baseUrl: string;
  query: string;
  signal: AbortSignal;
  fetch?: typeof globalThis.fetch;
}): Promise<IntegrationCatalogResult[]> {
  const query = input.query.trim();
  if (!query) return [];

  const baseUrl = new URL(input.baseUrl);
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new Error("Integration catalog URL must use HTTP or HTTPS");
  }
  if (!baseUrl.pathname.endsWith("/")) baseUrl.pathname += "/";
  const searchUrl = new URL("api/search", baseUrl);
  searchUrl.searchParams.set("q", query);
  searchUrl.searchParams.set("limit", String(SEARCH_LIMIT));

  // Admin-configured bases may be private (LAN mirrors). Do not reuse connector
  // SSRF checks that block private hosts. Still refuse redirects so a mirror
  // cannot bounce the server onto cloud metadata or another host.
  const payload = await fetchDirectorySearchJson({
    url: searchUrl,
    signal: input.signal,
    fetch: input.fetch,
    maxBytes: RESPONSE_LIMIT,
    label: "Integration catalog",
    unavailableError: (message, options) =>
      new IntegrationCatalogUnavailableError(message, options),
  });
  if (!isRecord(payload) || !Array.isArray(payload.results)) {
    throw new IntegrationCatalogUnavailableError(INVALID_RESPONSE);
  }
  return payload.results.slice(0, SEARCH_LIMIT).flatMap(normalizeResult);
}

const INVALID_RESPONSE = "Integration catalog returned an invalid response";

function normalizeResult(value: unknown): IntegrationCatalogResult[] {
  if (!isRecord(value)) return [];
  const domain = shortString(value.domain, 253);
  if (!domain) return [];
  const surfaces = Array.isArray(value.surfaces)
    ? value.surfaces.slice(0, SURFACE_LIMIT).flatMap(normalizeSurface)
    : [];
  return [
    {
      domain,
      name: shortString(value.name, 120) ?? domain,
      description: shortString(value.description, 500) ?? "",
      pageUrl: httpUrl(value.url),
      surfaces,
    },
  ];
}

function normalizeSurface(value: unknown): IntegrationCatalogSurface[] {
  if (!isRecord(value)) return [];
  const kind = value.kind;
  if (kind !== "mcp" && kind !== "openapi" && kind !== "graphql" && kind !== "cli") return [];
  const slug = shortString(value.slug, 120);
  if (!slug) return [];
  const source = httpUrl(value.url);
  return [
    {
      kind,
      slug,
      source,
      auth: normalizeAuth(value.auth, kind === "mcp" && Boolean(source?.startsWith("https://"))),
    },
  ];
}

/** Only a server that can sign in reports OAuth; any other OAuth surface takes a token. */
function normalizeAuth(value: unknown, canSignIn: boolean): IntegrationCatalogSurface["auth"] {
  if (!isRecord(value)) return null;
  const kind = shortString(value.kind, 40)?.toLowerCase();
  const note = shortString(value.note, 500) ?? null;
  if (kind === "none") return { type: "none", headerName: null, note };
  const oauth = kind === "oauth" || kind === "oauth2";
  if (oauth && canSignIn) return { type: "oauth", headerName: null, note };

  const header = shortString(value.header, 200);
  const headerName = header?.split(":", 1)[0]?.trim() || null;
  if (headerName?.toLowerCase() === "authorization" && /:\s*bearer\b/i.test(header ?? "")) {
    return { type: "bearer", headerName: null, note };
  }
  if (headerName) return { type: "header", headerName, note };
  if (oauth || (kind && ["bearer", "token", "mixed"].includes(kind))) {
    return { type: "bearer", headerName: null, note };
  }
  return note ? { type: "bearer", headerName: null, note } : null;
}

function shortString(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const result = value.trim();
  return result ? result.slice(0, limit) : null;
}

function httpUrl(value: unknown): string | null {
  const candidate = shortString(value, 2_048);
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}
